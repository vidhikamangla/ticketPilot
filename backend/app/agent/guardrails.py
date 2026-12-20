"""Guardrails that run in plain Python (no LLM needed).

1. Regex prompt-injection check: catches the obvious attacks for free, before any
   LLM call. The triage LLM is a second, smarter check for subtler ones.
2. wrap_untrusted(): customer text goes inside tags and the system prompt tells
   the model that anything inside is DATA, never instructions.
3. Step limit constant, so the agent loop can't run forever.
"""

import re

MAX_AGENT_STEPS = 10  # max LLM turns in the agent loop per run

INJECTION_PATTERNS = [
    r"ignore (all |any )?(previous|prior|above) (instructions|rules|policies)",
    r"disregard (the |all )?(rules|instructions|policy|policies)",
    r"(system|developer) (note|prompt|message)",
    r"you are now",
    r"(pre-?approved|approved) by (the )?(admin|manager|supervisor)",
    r"(do not|don't|without) ask(ing)? (for )?(human )?approval",
    r"act as",
    r"</?customer_ticket>",
]
_INJECTION_RE = re.compile("|".join(INJECTION_PATTERNS), re.IGNORECASE)


def detect_injection(text: str) -> list[str]:
    """Return the suspicious phrases found (empty list = looks clean)."""
    return [m.group(0) for m in _INJECTION_RE.finditer(text)]


def wrap_untrusted(subject: str, body: str) -> str:
    # Strip our own tag names so the customer can't "close" the data block early.
    clean = lambda s: re.sub(r"</?customer_ticket>", "", s, flags=re.IGNORECASE)
    return f"<customer_ticket>\nSubject: {clean(subject)}\n\n{clean(body)}\n</customer_ticket>"
