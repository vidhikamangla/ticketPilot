// Talking to the FastAPI backend.
// The agent streams Server-Sent Events ("data: {...}\n\n"). EventSource only supports GET,
// so we POST with fetch() and read the body stream ourselves. Passing an AbortSignal
// lets the Stop button cancel the request; the backend sees the disconnect and stops the graph.

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

export type Ticket = {
  id: string;
  customer_id: string;
  customer_name: string;
  subject: string;
  body: string;
  status: "open" | "resolved" | "escalated";
};

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

export type Triage = {
  category?: string;
  urgency?: string;
  sentiment?: string;
  order_id?: string | null;
  injection_suspected?: boolean;
  summary?: string;
  error?: string;
};

export type Summary = {
  outcome: "resolved" | "escalated" | "denied" | "needs_info";
  actions_taken: string[];
  customer_reply: string;
  internal_note: string;
  follow_ups: string[];
};

export type Usage = Record<string, { input_tokens: number; output_tokens: number; total_tokens: number }>;

// Every event the backend can send (see node_events() in backend/app/main.py)
export type AgentEvent =
  | { type: "run"; thread_id: string }
  | { type: "token"; text: string }
  | { type: "guardrail"; flags: string[] }
  | { type: "triage"; triage: Triage; flags: string[] | null }
  | { type: "agent_step"; step: number; text: string; tool_calls: ToolCall[] }
  | { type: "tool_result"; tool_call_id: string; name: string; result: unknown; is_error: boolean; source: string }
  | { type: "approval_required"; actions: ToolCall[] }
  | { type: "summary"; summary: Summary }
  | { type: "done"; status: "finished" | "waiting_approval"; latency_ms: number; usage: Usage }
  | { type: "error"; message: string; retryable: boolean };

export async function getJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, init);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

export async function streamAgent(
  path: string,
  body: unknown,
  onEvent: (e: AgentEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Server error ${res.status}: ${await res.text()}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE events are separated by a blank line; the last piece may be incomplete.
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      const line = part.trim();
      if (line.startsWith("data: ")) onEvent(JSON.parse(line.slice(6)) as AgentEvent);
    }
  }
}
