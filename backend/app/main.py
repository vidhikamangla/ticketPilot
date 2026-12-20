"""FastAPI entry point for TicketPilot.

Endpoints
  GET  /health                      liveness (also used by the UI to wake the free server)
  GET  /tickets, /customers, /actions
  POST /reset                       re-seed the demo database
  POST /runs                        start an agent run          -> Server-Sent Events stream
  POST /runs/{thread_id}/resume     approve / reject an action  -> SSE stream
  POST /runs/{thread_id}/retry      continue from the last checkpoint after an error -> SSE
  /mcp-server/mcp                   the ShopOps MCP server over streamable HTTP

Run locally (from backend/):  uvicorn app.main:app --reload
"""

import asyncio
import json
import logging
import os
import time
import uuid
from contextlib import AsyncExitStack, asynccontextmanager

from dotenv import load_dotenv

load_dotenv()  # must run before modules that read env vars at import time

from fastapi import FastAPI, HTTPException  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import StreamingResponse  # noqa: E402
from langchain_core.callbacks import UsageMetadataCallbackHandler  # noqa: E402
from langchain_core.messages import AIMessage, ToolMessage  # noqa: E402
from langchain_mcp_adapters.tools import load_mcp_tools  # noqa: E402
from langgraph.types import Command  # noqa: E402
from mcp.shared.memory import create_connected_server_and_client_session  # noqa: E402

from app import observability  # noqa: E402
from app.agent.graph import _tool_text, build_graph  # noqa: E402
from app.agent.schemas import ResumeRequest, RunRequest  # noqa: E402
from app.mcp_server import db  # noqa: E402
from app.mcp_server.server import mcp  # noqa: E402

logging.getLogger("mcp").setLevel(logging.WARNING)
log = logging.getLogger("ticketpilot")

mcp_http_app = mcp.streamable_http_app()  # must be created before session_manager is used
STATE: dict = {}


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    async with AsyncExitStack() as stack:
        # 1) the MCP server for external clients (Claude Desktop, MCP Inspector)
        await stack.enter_async_context(mcp.session_manager.run())
        # 2) our own agent connects to the same MCP server through an in-memory
        #    MCP session: real MCP protocol, no network hop.
        session = await stack.enter_async_context(create_connected_server_and_client_session(mcp))
        tools = await load_mcp_tools(session)
        STATE["graph"] = build_graph(tools)
        STATE["tool_names"] = [t.name for t in tools]
        yield
    observability.flush()


app = FastAPI(title="TicketPilot API", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("FRONTEND_ORIGINS", "http://localhost:3000").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)
app.mount("/mcp-server", mcp_http_app)


# ---------------------------------------------------------------- simple endpoints

@app.get("/health")
def health():
    return {"status": "ok", "tools": STATE.get("tool_names", [])}


@app.get("/tickets")
def get_tickets():
    return db.list_tickets()


@app.get("/customers")
def get_customers():
    return db.list_customers()


@app.get("/actions")
def get_actions():
    return db.list_actions()


@app.post("/reset")
def reset():
    db.init_db()
    return {"ok": True}


# ---------------------------------------------------------------- streaming agent runs

def sse(event: dict) -> str:
    return f"data: {json.dumps(event, default=str)}\n\n"


def _parse(text: str):
    try:
        return json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return text


def friendly_error(e: Exception) -> str:
    msg = str(e)
    if "429" in msg or "RESOURCE_EXHAUSTED" in msg or "quota" in msg.lower():
        return "The Gemini API rate limit was hit (free tier). Wait about a minute, then press Retry."
    if "timeout" in msg.lower() or "deadline" in msg.lower():
        return "The model took too long to answer. Press Retry."
    return f"{type(e).__name__}: {msg[:300]}"


async def stream_graph(graph_input, thread_id: str):
    """Run (or resume) the graph and translate LangGraph's stream into UI events."""
    graph = STATE["graph"]
    usage = UsageMetadataCallbackHandler()
    callbacks = [usage]
    if (lf := observability.get_langfuse_handler()) is not None:
        callbacks.append(lf)
    config = {
        "configurable": {"thread_id": thread_id},
        "recursion_limit": 40,  # hard backstop on top of MAX_AGENT_STEPS
        "callbacks": callbacks,
        "metadata": {"langfuse_session_id": thread_id},
    }
    started = time.perf_counter()
    yield sse({"type": "run", "thread_id": thread_id})
    try:
        async for mode, data in graph.astream(graph_input, config, stream_mode=["updates", "messages"]):
            if mode == "messages":
                chunk, meta = data
                if meta.get("langgraph_node") == "agent" and isinstance(chunk, AIMessage) and chunk.text:
                    yield sse({"type": "token", "text": chunk.text})
                continue
            for node, update in data.items():
                for ev in node_events(node, update):
                    yield sse(ev)
        snapshot = await graph.aget_state(config)
        status = "waiting_approval" if snapshot.next else "finished"
        yield sse({
            "type": "done",
            "status": status,
            "latency_ms": round((time.perf_counter() - started) * 1000),
            "usage": usage.usage_metadata,
        })
    except asyncio.CancelledError:   # user pressed Stop -> client disconnected
        log.info("run %s cancelled by client", thread_id)
        raise
    except Exception as e:
        log.exception("run %s failed", thread_id)
        yield sse({"type": "error", "message": friendly_error(e), "retryable": True})


def node_events(node: str, update) -> list[dict]:
    if node == "__interrupt__":
        return [{**i.value, "type": "approval_required"} for i in update]
    if not update:
        return []
    if node == "guardrail":
        return [{"type": "guardrail", "flags": update.get("flags", [])}]
    if node == "triage":
        return [{"type": "triage", "triage": update.get("triage"), "flags": update.get("flags")}]
    if node == "agent":
        msg = update["messages"][-1]
        return [{
            "type": "agent_step",
            "step": update.get("steps"),
            "text": msg.text,
            "tool_calls": [{"id": tc["id"], "name": tc["name"], "args": tc["args"]} for tc in msg.tool_calls],
        }]
    if node in ("tools", "approval"):
        events = []
        for m in update.get("messages", []):
            if isinstance(m, ToolMessage):
                text = _tool_text(m)
                is_error = m.status == "error" or text.startswith(("Error", "BLOCKED", "REJECTED"))
                events.append({
                    "type": "tool_result",
                    "tool_call_id": m.tool_call_id,
                    "name": m.name,
                    "result": _parse(text),
                    "is_error": is_error,
                    "source": node,
                })
        return events
    if node == "summarize":
        return [{"type": "summary", "summary": update.get("summary")}]
    return []


def _stream(gen) -> StreamingResponse:
    return StreamingResponse(gen, media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.post("/runs")
async def start_run(req: RunRequest):
    if req.ticket_id:
        ticket = db.get_ticket(req.ticket_id)
        if ticket is None:
            raise HTTPException(404, f"Ticket {req.ticket_id} not found")
    elif req.customer_id and req.subject and req.body:
        try:
            ticket = db.create_ticket(req.customer_id, req.subject, req.body)
        except ValueError as e:
            raise HTTPException(400, str(e))
    else:
        raise HTTPException(422, "Send ticket_id, or customer_id + subject + body")
    thread_id = f"{ticket['id']}-{uuid.uuid4().hex[:8]}"
    graph_input = {
        "ticket": {k: ticket[k] for k in ("id", "customer_id", "subject", "body")},
        "messages": [], "flags": [], "triage": None, "steps": 0, "summary": None,
    }
    return _stream(stream_graph(graph_input, thread_id))


@app.post("/runs/{thread_id}/resume")
async def resume_run(thread_id: str, req: ResumeRequest):
    return _stream(stream_graph(Command(resume=req.model_dump()), thread_id))


@app.post("/runs/{thread_id}/retry")
async def retry_run(thread_id: str):
    # Input None = "continue from the last saved checkpoint" (LangGraph durability).
    return _stream(stream_graph(None, thread_id))
