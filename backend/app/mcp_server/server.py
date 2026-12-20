"""ShopOps MCP server: the shop's backend exposed as MCP tools.

The agent never touches the database directly. It can only act through these
tools, and every tool validates its inputs (Pydantic Field constraints become the
JSON schema the LLM sees, and are enforced again by FastMCP when called).

Business rules that must NEVER be broken (e.g. "refund can't exceed what was paid")
are enforced HERE in code, not just in the prompt: the LLM can be tricked, code can't.

Run standalone for MCP Inspector / Claude Desktop:
    python -m app.mcp_server.server            (stdio transport)
It is also mounted inside FastAPI at /mcp-server/mcp (streamable HTTP).
"""

import json
from datetime import datetime, timezone
from typing import Annotated

from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import Field

from app.mcp_server import db
from app.rag import retriever

mcp = FastMCP(
    "ShopOps",
    instructions="Customer-support tools for an Indian e-commerce store (orders, shipping, payments, policy).",
    stateless_http=True,
    json_response=True,
    streamable_http_path="/mcp",
    # The server runs behind Render's proxy, so we can't pin the Host header.
    transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
)

OrderId = Annotated[str, Field(pattern=r"^O\d{4}$", description="Order id, e.g. O1001")]
CustomerId = Annotated[str, Field(pattern=r"^C\d{3}$", description="Customer id, e.g. C001")]
TicketId = Annotated[str, Field(min_length=1, max_length=20, description="Ticket id, e.g. T-101")]

# Tools that move money or contact the customer. The agent graph pauses for human
# approval before any of these run.
SENSITIVE_TOOLS = {"issue_refund", "create_replacement", "send_customer_email"}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _days_since(iso: str | None) -> int | None:
    if not iso:
        return None
    return (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).days


def _log_action(conn, ticket_id: str, kind: str, payload: dict) -> None:
    conn.execute(
        "INSERT INTO actions (ticket_id, kind, payload, created_at) VALUES (?,?,?,?)",
        (ticket_id, kind, json.dumps(payload), _now()),
    )


def _order_row(conn, order_id: str):
    row = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    if row is None:
        raise ValueError(f"Order {order_id} not found")
    return row


# ---------------------------------------------------------------- read-only tools

@mcp.tool()
def get_customer(customer_id: CustomerId) -> dict:
    """Look up a customer: name, email, tier, saved notes from past tickets, and their order ids."""
    with db.get_conn() as conn:
        c = conn.execute("SELECT * FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if c is None:
            raise ValueError(f"Customer {customer_id} not found")
        orders = [r["id"] for r in conn.execute(
            "SELECT id FROM orders WHERE customer_id = ?", (customer_id,))]
    return {**dict(c), "order_ids": orders}


@mcp.tool()
def get_order(order_id: OrderId) -> dict:
    """Get an order: item, amount, status, order/delivery dates and days since delivery."""
    with db.get_conn() as conn:
        o = dict(_order_row(conn, order_id))
    o["days_since_delivery"] = _days_since(o["delivered_at"])
    o["days_since_order"] = _days_since(o["placed_at"])
    return o


@mcp.tool()
def track_shipment(order_id: OrderId) -> dict:
    """Get carrier tracking for an order: carrier, status (in_transit/delivered/lost) and scan events."""
    with db.get_conn() as conn:
        s = conn.execute("SELECT * FROM shipments WHERE order_id = ?", (order_id,)).fetchone()
    if s is None:
        raise ValueError(f"No shipment found for order {order_id}")
    s = dict(s)
    s["events"] = json.loads(s["events"])
    s["days_since_last_update"] = _days_since(s["last_update"])
    return s


@mcp.tool()
def get_payments(order_id: OrderId) -> dict:
    """List all payments captured or refunded for an order. Use it to detect duplicate charges."""
    with db.get_conn() as conn:
        _order_row(conn, order_id)
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM payments WHERE order_id = ? ORDER BY id", (order_id,))]
    captured = sum(p["amount_inr"] for p in rows if p["status"] == "captured")
    return {"order_id": order_id, "payments": rows, "total_captured_inr": captured}


@mcp.tool()
def search_policy(query: Annotated[str, Field(min_length=3, max_length=300)]) -> dict:
    """Search the company support policy. Ask a specific question, e.g.
    'refund window for damaged items'. Call again with a refined query if results don't answer it."""
    return {"query": query, "results": retriever.search(query, k=3)}


# ---------------------------------------------------------------- action tools

@mcp.tool()
def escalate_to_human(
    ticket_id: TicketId,
    reason: Annotated[str, Field(min_length=5, max_length=500)],
) -> dict:
    """Hand the ticket to a human supervisor (fraud suspicion, policy exceptions, large refunds).
    No money moves."""
    with db.get_conn() as conn:
        _log_action(conn, ticket_id, "escalation", {"reason": reason})
        conn.execute("UPDATE tickets SET status = 'escalated' WHERE id = ?", (ticket_id,))
    return {"ok": True, "ticket_id": ticket_id, "status": "escalated"}


@mcp.tool()
def save_customer_note(
    customer_id: CustomerId,
    note: Annotated[str, Field(min_length=5, max_length=300)],
) -> dict:
    """Save a short note about the customer for future tickets (memory across sessions),
    e.g. 'Received goodwill refund on O1004'."""
    with db.get_conn() as conn:
        conn.execute(
            "UPDATE customers SET notes = TRIM(notes || ' ' || ?) WHERE id = ?",
            (note, customer_id),
        )
    return {"ok": True}


@mcp.tool()
def issue_refund(
    ticket_id: TicketId,
    order_id: OrderId,
    amount_inr: Annotated[float, Field(gt=0, le=10000, description="Refund amount in INR, max 10000")],
    reason: Annotated[str, Field(min_length=5, max_length=300)],
    payment_id: Annotated[str | None, Field(description="Specific payment to refund, e.g. for a duplicate charge")] = None,
) -> dict:
    """SENSITIVE (needs human approval). Refund money to the customer for an order."""
    with db.get_conn() as conn:
        _order_row(conn, order_id)
        if payment_id:
            p = conn.execute(
                "SELECT * FROM payments WHERE id = ? AND order_id = ?", (payment_id, order_id)
            ).fetchone()
            if p is None or p["status"] != "captured":
                raise ValueError(f"Payment {payment_id} is not a captured payment of {order_id}")
            refundable = p["amount_inr"]
        else:
            refundable = conn.execute(
                "SELECT COALESCE(SUM(amount_inr),0) FROM payments WHERE order_id=? AND status='captured'",
                (order_id,),
            ).fetchone()[0]
        # Hard business rule enforced in code, whatever the LLM says:
        if amount_inr > refundable:
            raise ValueError(
                f"Refund of Rs {amount_inr} exceeds refundable amount Rs {refundable} for {order_id}"
            )
        if payment_id:
            conn.execute("UPDATE payments SET status='refunded' WHERE id=?", (payment_id,))
        else:
            conn.execute(
                "UPDATE payments SET status='refunded' WHERE order_id=? AND status='captured'", (order_id,)
            )
            conn.execute("UPDATE orders SET status='refunded' WHERE id=?", (order_id,))
        payload = {"order_id": order_id, "amount_inr": amount_inr, "payment_id": payment_id, "reason": reason}
        _log_action(conn, ticket_id, "refund", payload)
    return {"ok": True, "refund_id": f"RF-{order_id}-{int(amount_inr)}", **payload}


@mcp.tool()
def create_replacement(
    ticket_id: TicketId,
    order_id: OrderId,
    reason: Annotated[str, Field(min_length=5, max_length=300)],
) -> dict:
    """SENSITIVE (needs human approval). Ship a free replacement of the same item."""
    with db.get_conn() as conn:
        o = _order_row(conn, order_id)
        if o["status"] in ("refunded", "replaced"):
            raise ValueError(f"Order {order_id} was already {o['status']}")
        conn.execute("UPDATE orders SET status='replaced' WHERE id=?", (order_id,))
        new_id = f"R{order_id[1:]}"
        payload = {"order_id": order_id, "replacement_order_id": new_id, "item": o["item"], "reason": reason}
        _log_action(conn, ticket_id, "replacement", payload)
    return {"ok": True, **payload}


@mcp.tool()
def send_customer_email(
    ticket_id: TicketId,
    customer_id: CustomerId,
    subject: Annotated[str, Field(min_length=3, max_length=150)],
    body: Annotated[str, Field(min_length=20, max_length=3000)],
) -> dict:
    """SENSITIVE (needs human approval). Email the customer (simulated: logged, not really sent)."""
    with db.get_conn() as conn:
        c = conn.execute("SELECT email FROM customers WHERE id=?", (customer_id,)).fetchone()
        if c is None:
            raise ValueError(f"Customer {customer_id} not found")
        payload = {"to": c["email"], "subject": subject, "body": body}
        _log_action(conn, ticket_id, "email", payload)
        conn.execute("UPDATE tickets SET status='resolved' WHERE id=? AND status='open'", (ticket_id,))
    return {"ok": True, "sent_to": c["email"]}


if __name__ == "__main__":
    db.init_db()
    mcp.run()  # stdio
