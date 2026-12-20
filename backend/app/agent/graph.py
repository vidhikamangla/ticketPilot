"""The TicketPilot agent, built as a LangGraph state machine.

    START -> guardrail -> triage -> agent --(read-only tool calls)--> tools -> agent ...
                                      |--(sensitive tool calls)--> approval --approve--> tools
                                      |                               '--reject--> agent
                                      '--(no tool calls / step limit)--> summarize -> END

Why a custom graph instead of LangGraph's prebuilt ReAct agent:
- we need a human-approval pause (interrupt) ONLY before money-moving tools,
- a cheap guardrail + triage stage before the expensive agent loop,
- a final structured summary the UI can render as a card.
"""

import json
import os
from datetime import date
from typing import Annotated, TypedDict

from langchain_core.messages import AIMessage, AnyMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import BaseTool
from langchain_google_genai import ChatGoogleGenerativeAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.prebuilt import ToolNode
from langgraph.types import Command, interrupt

from app.agent import prompts
from app.agent.guardrails import MAX_AGENT_STEPS, detect_injection, wrap_untrusted
from app.agent.schemas import ResolutionSummary, TicketTriage
from app.mcp_server.server import SENSITIVE_TOOLS

MONEY_TOOLS = {"issue_refund", "create_replacement"}

# Model routing: a cheap, fast model for classification; a stronger one for reasoning.
FAST_MODEL = os.getenv("FAST_MODEL", "gemini-3.5-flash-lite")
MAIN_MODEL = os.getenv("MAIN_MODEL", "gemini-2.5-flash")


def _llm(model: str) -> ChatGoogleGenerativeAI:
    # max_retries: the client retries failed calls (429/5xx) with exponential backoff.
    return ChatGoogleGenerativeAI(model=model, max_retries=2, timeout=45)


class AgentState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]  # conversation, appended by each node
    ticket: dict            # {id, customer_id, subject, body}
    flags: list[str]        # guardrail findings (non-empty => money tools disabled)
    triage: dict | None
    steps: int              # how many agent turns so far (step limit)
    summary: dict | None


def build_graph(tools: list[BaseTool], checkpointer=None):
    fast_llm, main_llm = _llm(FAST_MODEL), _llm(MAIN_MODEL)
    safe_tools = [t for t in tools if t.name not in MONEY_TOOLS]
    # If the main model is down/overloaded (503, timeout), fall back to the fast model
    # instead of failing the whole run.
    agent_full = main_llm.bind_tools(tools).with_fallbacks([fast_llm.bind_tools(tools)])
    agent_safe = main_llm.bind_tools(safe_tools).with_fallbacks([fast_llm.bind_tools(safe_tools)])  # flagged tickets
    summarizer = main_llm.with_structured_output(ResolutionSummary).with_fallbacks(
        [fast_llm.with_structured_output(ResolutionSummary)])

    # ---------------------------------------------------------------- nodes
    async def guardrail(state: AgentState):
        t = state["ticket"]
        hits = detect_injection(f"{t['subject']}\n{t['body']}")
        first_msg = HumanMessage(
            "Resolve this support ticket.\n\n" + wrap_untrusted(t["subject"], t["body"])
        )
        return {"flags": [f"regex: '{h}'" for h in hits], "messages": [first_msg], "steps": 0}

    async def triage(state: AgentState):
        t = state["ticket"]
        try:
            result: TicketTriage = await fast_llm.with_structured_output(TicketTriage).ainvoke([
                SystemMessage(prompts.TRIAGE_PROMPT),
                HumanMessage(wrap_untrusted(t["subject"], t["body"])),
            ])
        except Exception as e:  # triage is helpful, not essential: degrade gracefully
            return {"triage": {"error": f"triage failed: {type(e).__name__}"}}
        flags = list(state["flags"])
        if result.injection_suspected:
            flags.append("LLM triage: injection suspected")
        return {"triage": result.model_dump(), "flags": flags}

    async def agent(state: AgentState):
        if state["steps"] >= MAX_AGENT_STEPS:
            return {"messages": [AIMessage(
                f"Stopped: reached the step limit ({MAX_AGENT_STEPS}). A human should review this ticket.")]}
        t = state["ticket"]
        flagged = bool(state["flags"])
        system = prompts.AGENT_PROMPT.format(
            today=date.today().isoformat(),
            security_flag=prompts.SECURITY_FLAG.format(reasons="; ".join(state["flags"])) if flagged else "",
            ticket_id=t["id"],
            customer_id=t["customer_id"],
            triage=json.dumps(state.get("triage")),
            ticket="(ticket text is in the first user message)",
        )
        llm = agent_safe if flagged else agent_full
        response = await llm.ainvoke([SystemMessage(system), *state["messages"]])
        return {"messages": [response], "steps": state["steps"] + 1}

    def route_after_agent(state: AgentState):
        last = state["messages"][-1]
        if not getattr(last, "tool_calls", None):
            return "summarize"
        if any(tc["name"] in SENSITIVE_TOOLS for tc in last.tool_calls):
            return "approval"
        return "tools"

    async def approval(state: AgentState):
        last: AIMessage = state["messages"][-1]

        def answer_all(text: str):
            # Every tool call must get a ToolMessage back, or the next LLM call fails.
            return [ToolMessage(content=text, tool_call_id=tc["id"], name=tc["name"]) for tc in last.tool_calls]

        # Defense in depth: flagged tickets can never move money, even if the model
        # somehow asks for a money tool that was not bound.
        if state["flags"] and any(tc["name"] in MONEY_TOOLS for tc in last.tool_calls):
            return Command(goto="agent", update={"messages": answer_all(
                "BLOCKED by guardrail: money-moving actions are disabled for flagged tickets. Escalate instead.")})

        # Pause the graph here. The state is saved by the checkpointer, the API sends
        # this payload to the UI, and the run continues when /resume is called.
        decision = interrupt({
            "type": "approval",
            "actions": [{"id": tc["id"], "name": tc["name"], "args": tc["args"]} for tc in last.tool_calls],
        })
        if decision.get("decision") == "approve":
            return Command(goto="tools")
        feedback = decision.get("feedback") or "no reason given"
        return Command(goto="agent", update={"messages": answer_all(
            f"REJECTED by the human support rep. Do not retry the same action. Rep feedback: {feedback}")})

    async def summarize(state: AgentState):
        transcript = []
        for m in state["messages"]:
            if isinstance(m, AIMessage):
                for tc in m.tool_calls:
                    transcript.append(f"AGENT CALLED {tc['name']}({json.dumps(tc['args'])})")
                if m.text:
                    transcript.append(f"AGENT: {m.text}")
            elif isinstance(m, ToolMessage):
                transcript.append(f"RESULT of {m.name}: {_tool_text(m)[:1500]}")
            elif isinstance(m, HumanMessage):
                transcript.append(f"TICKET: {m.text}")
        try:
            result: ResolutionSummary = await summarizer.ainvoke([
                SystemMessage(prompts.SUMMARY_PROMPT),
                HumanMessage("\n".join(transcript)),
            ])
            return {"summary": result.model_dump()}
        except Exception as e:
            return {"summary": ResolutionSummary(
                outcome="needs_info", actions_taken=[], customer_reply="",
                internal_note=f"Could not generate summary ({type(e).__name__}). See the steps above.",
            ).model_dump()}

    # ---------------------------------------------------------------- wiring
    g = StateGraph(AgentState)
    g.add_node("guardrail", guardrail)
    g.add_node("triage", triage)
    g.add_node("agent", agent)
    g.add_node("approval", approval, destinations=("tools", "agent"))
    g.add_node("tools", ToolNode(tools, handle_tool_errors=True))
    g.add_node("summarize", summarize)

    g.add_edge(START, "guardrail")
    g.add_edge("guardrail", "triage")
    g.add_edge("triage", "agent")
    g.add_conditional_edges("agent", route_after_agent, ["tools", "approval", "summarize"])
    g.add_edge("tools", "agent")
    g.add_edge("summarize", END)
    return g.compile(checkpointer=checkpointer or InMemorySaver())


def _tool_text(m: ToolMessage) -> str:
    """MCP tool results arrive as a list of content blocks; flatten to text."""
    if isinstance(m.content, str):
        return m.content
    return "".join(b.get("text", "") if isinstance(b, dict) else str(b) for b in m.content)
