"""Langfuse tracing: every LLM call, tool call, token count and latency per run.

Langfuse reads LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_HOST from env.
If the keys are missing (e.g. local dev), tracing is simply off: the app still works.
"""

import os


def langfuse_enabled() -> bool:
    keys = [os.getenv("LANGFUSE_PUBLIC_KEY", ""), os.getenv("LANGFUSE_SECRET_KEY", "")]
    return all(k and not k.endswith("...") for k in keys)  # ignore .env.example placeholders


def get_langfuse_handler():
    if not langfuse_enabled():
        return None
    from langfuse.langchain import CallbackHandler
    return CallbackHandler()


def flush():
    if langfuse_enabled():
        from langfuse import get_client
        get_client().flush()
