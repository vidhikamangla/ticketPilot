"use client";
// Main screen: ticket inbox (left) | live agent run (middle) | audit log (right).
// All agent state comes from the SSE stream; applyEvent() turns events into timeline items.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  API_URL, getJSON, streamAgent,
  type AgentEvent, type Summary, type Ticket, type ToolCall, type Triage, type Usage,
} from "@/lib/api";
import { ToolResult } from "@/components/ToolResult";
import { ApprovalCard, LABELS } from "@/components/ApprovalCard";
import { SummaryCard } from "@/components/SummaryCard";

type ToolItem = ToolCall & {
  kind: "tool";
  status: "running" | "needs_approval" | "done" | "error" | "rejected";
  result?: unknown;
};
type Item =
  | { kind: "guardrail"; flags: string[] }
  | { kind: "triage"; triage: Triage; flags: string[] }
  | { kind: "thought"; step: number; text: string }
  | ToolItem;

type Status = "waking" | "offline" | "idle" | "running" | "waiting_approval" | "finished" | "error" | "stopped";
type Action = { id: number; ticket_id: string; kind: string; payload: Record<string, unknown>; created_at: string };
type Customer = { id: string; name: string };

export default function Home() {
  const [status, setStatus] = useState<Status>("waking");
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selected, setSelected] = useState<Ticket | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [liveText, setLiveText] = useState("");
  const [approval, setApproval] = useState<ToolCall[] | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<{ latency: number; tokens: number }>({ latency: 0, tokens: 0 });
  const [actions, setActions] = useState<Action[]>([]);
  const [showCustom, setShowCustom] = useState(false);
  const threadId = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    const [t, a] = await Promise.all([getJSON<Ticket[]>("/tickets"), getJSON<Action[]>("/actions")]);
    setTickets(t);
    setActions(a);
  }, []);

  // Wake the backend (the free Render instance sleeps after 15 min idle; first hit takes ~50s).
  const wake = useCallback(async () => {
    setStatus("waking");
    for (let i = 0; i < 12; i++) {
      try {
        await getJSON("/health");
        setCustomers(await getJSON<Customer[]>("/customers"));
        await refresh();
        setStatus("idle");
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    setStatus("offline");
  }, [refresh]);

  useEffect(() => { wake(); }, [wake]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [items, liveText, approval, summary]);

  // ---------------------------------------------------------------- stream -> UI state
  const applyEvent = useCallback((e: AgentEvent) => {
    switch (e.type) {
      case "run":
        threadId.current = e.thread_id;
        break;
      case "token":
        setLiveText((t) => t + e.text);
        break;
      case "guardrail":
        setItems((it) => [...it, { kind: "guardrail", flags: e.flags }]);
        break;
      case "triage":
        setItems((it) => [...it, { kind: "triage", triage: e.triage, flags: e.flags ?? [] }]);
        break;
      case "agent_step":
        setLiveText("");
        setItems((it) => [
          ...it,
          ...(e.text ? [{ kind: "thought" as const, step: e.step, text: e.text }] : []),
          ...e.tool_calls.map((tc) => ({ ...tc, kind: "tool" as const, status: "running" as const })),
        ]);
        break;
      case "approval_required": {
        setApproval(e.actions);
        const ids = new Set(e.actions.map((a) => a.id));
        setItems((it) => it.map((x) => (x.kind === "tool" && ids.has(x.id) ? { ...x, status: "needs_approval" } : x)));
        break;
      }
      case "tool_result":
        setItems((it) => it.map((x) =>
          x.kind === "tool" && x.id === e.tool_call_id
            ? {
                ...x,
                result: e.result,
                status: e.is_error
                  ? (String(e.result).startsWith("REJECTED") ? "rejected" : "error")
                  : "done",
              }
            : x));
        break;
      case "summary":
        setSummary(e.summary);
        break;
      case "done": {
        const tokens = Object.values(e.usage ?? ({} as Usage)).reduce((s, u) => s + u.total_tokens, 0);
        setStats((s) => ({ latency: s.latency + e.latency_ms, tokens: s.tokens + tokens }));
        setStatus(e.status);
        break;
      }
      case "error":
        setError(e.message);
        setStatus("error");
        break;
    }
  }, []);

  const runStream = useCallback(async (path: string, body?: unknown) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setError(null);
    setStatus("running");
    try {
      await streamAgent(path, body, applyEvent, ctrl.signal);
    } catch (err) {
      if (ctrl.signal.aborted) return; // user pressed Stop
      setError(err instanceof Error ? err.message : String(err));
      setStatus("error");
    } finally {
      refresh().catch(() => {});
    }
  }, [applyEvent, refresh]);

  const reset = () => {
    setItems([]); setLiveText(""); setApproval(null); setSummary(null); setError(null);
    setStats({ latency: 0, tokens: 0 }); threadId.current = null;
  };

  const startTicket = (t: Ticket) => {
    reset(); setSelected(t); setShowCustom(false);
    runStream("/runs", { ticket_id: t.id });
  };

  const startCustom = (customer_id: string, subject: string, body: string) => {
    reset(); setShowCustom(false);
    setSelected({ id: "new", customer_id, customer_name: customers.find((c) => c.id === customer_id)?.name ?? "", subject, body, status: "open" });
    runStream("/runs", { customer_id, subject, body });
  };

  const decide = (decision: "approve" | "reject", feedback?: string) => {
    setApproval(null);
    if (decision === "reject") {
      setItems((it) => it.map((x) => (x.kind === "tool" && x.status === "needs_approval" ? { ...x, status: "rejected" } : x)));
    }
    runStream(`/runs/${threadId.current}/resume`, { decision, feedback });
  };

  const stop = () => {
    abortRef.current?.abort();
    setLiveText("");
    setStatus("stopped");
    setItems((it) => it.map((x) => (x.kind === "tool" && x.status === "running" ? { ...x, status: "error", result: "Stopped by user" } : x)));
  };

  const retry = () => {
    if (threadId.current) runStream(`/runs/${threadId.current}/retry`);
    else if (selected) startTicket(selected);
  };

  const resetDemo = async () => {
    await getJSON("/reset", { method: "POST" });
    reset(); setSelected(null); setStatus("idle"); refresh();
  };

  const busy = status === "running";

  // ---------------------------------------------------------------- render
  return (
    <div className="flex h-screen flex-col bg-slate-50 text-slate-900">
      <header className="flex items-center justify-between border-b border-slate-200 bg-white px-5 py-3">
        <div>
          <h1 className="text-lg font-bold">
            <span className="text-violet-600">Ticket</span>Pilot
          </h1>
          <p className="text-xs text-slate-500">AI agent that investigates & resolves support tickets — you approve anything that moves money.</p>
        </div>
        <div className="flex items-center gap-3 text-xs text-slate-500">
          {stats.tokens > 0 && <span>{stats.tokens.toLocaleString()} tokens · {(stats.latency / 1000).toFixed(1)}s</span>}
          <StatusPill status={status} />
          <button onClick={resetDemo} disabled={busy || status === "waking"} className="rounded border px-2 py-1 hover:bg-slate-100 disabled:opacity-40">
            Reset demo data
          </button>
        </div>
      </header>

      {status === "waking" && (
        <Banner tone="sky">⏳ Waking up the backend server (free hosting sleeps when idle — this can take up to a minute)…</Banner>
      )}
      {status === "offline" && (
        <Banner tone="rose">
          Could not reach the backend at {API_URL}. <button className="underline" onClick={wake}>Try again</button>
        </Banner>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[300px_1fr_300px]">
        {/* ------------- inbox ------------- */}
        <aside className="overflow-y-auto border-r border-slate-200 bg-white p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-500">INBOX</h2>
            <button onClick={() => setShowCustom((s) => !s)} disabled={busy} className="text-xs text-violet-600 hover:underline disabled:opacity-40">
              + Write a ticket
            </button>
          </div>
          {showCustom && <CustomTicketForm customers={customers} onSubmit={startCustom} />}
          <ul className="space-y-2">
            {tickets.map((t) => (
              <li key={t.id}>
                <button
                  disabled={busy || status === "waking"}
                  onClick={() => startTicket(t)}
                  className={`w-full rounded-lg border p-3 text-left transition hover:border-violet-400 disabled:cursor-not-allowed ${
                    selected?.id === t.id ? "border-violet-500 bg-violet-50" : "border-slate-200"
                  }`}
                >
                  <div className="flex justify-between text-xs text-slate-400">
                    <span>{t.id} · {t.customer_name}</span>
                    <TicketStatus status={t.status} />
                  </div>
                  <div className="text-sm font-medium">{t.subject}</div>
                  <div className="line-clamp-2 text-xs text-slate-500">{t.body}</div>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {/* ------------- agent run ------------- */}
        <main className="overflow-y-auto p-5">
          {!selected ? (
            <div className="mx-auto mt-20 max-w-md text-center text-slate-500">
              <p className="text-lg font-medium text-slate-700">Pick a ticket to let the agent work on it.</p>
              <p className="mt-2 text-sm">
                It will look up the customer, order, shipment and payments over MCP, check company policy,
                then propose actions. Refunds, replacements and emails wait for your approval.
                Try <b>T-105</b> to see a prompt-injection attack get blocked.
              </p>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-3">
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-xs text-slate-400">{selected.id !== "new" && selected.id} · {selected.customer_name} ({selected.customer_id})</div>
                <h2 className="font-semibold">{selected.subject}</h2>
                <p className="mt-1 whitespace-pre-wrap text-sm text-slate-600">{selected.body}</p>
              </div>

              {items.map((item, i) => <TimelineItem key={i} item={item} />)}

              {busy && (
                <div className="flex items-center gap-3 rounded-lg border border-violet-200 bg-violet-50 p-3 text-sm text-violet-800">
                  <span className="h-2 w-2 animate-ping rounded-full bg-violet-500" />
                  <span className="flex-1">{liveText || "Agent is working…"}</span>
                  <button onClick={stop} className="rounded-md bg-white px-3 py-1 text-xs font-medium text-rose-700 shadow-sm hover:bg-rose-50">
                    ■ Stop
                  </button>
                </div>
              )}

              {approval && <ApprovalCard actions={approval} disabled={busy} onDecide={decide} />}

              {status === "error" && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
                  <b>Something went wrong.</b> {error}
                  <button onClick={retry} className="ml-3 rounded bg-rose-600 px-3 py-1 text-xs font-medium text-white">Retry</button>
                </div>
              )}
              {status === "stopped" && (
                <div className="rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-600">
                  Run stopped. <button onClick={retry} className="text-violet-600 underline">Continue from last step</button>
                </div>
              )}

              {summary && <SummaryCard summary={summary} />}
              <div ref={bottomRef} />
            </div>
          )}
        </main>

        {/* ------------- audit log ------------- */}
        <aside className="overflow-y-auto border-l border-slate-200 bg-white p-3">
          <h2 className="mb-2 text-sm font-semibold text-slate-500">AUDIT LOG</h2>
          <p className="mb-2 text-xs text-slate-400">Every consequential action the agent executed (from the ShopOps database).</p>
          {actions.length === 0 && <p className="text-xs text-slate-400">No actions yet.</p>}
          <ul className="space-y-2">
            {actions.map((a) => (
              <li key={a.id} className="rounded-md border border-slate-100 p-2 text-xs">
                <div className="flex justify-between">
                  <b className="capitalize">{a.kind}</b>
                  <span className="text-slate-400">{a.ticket_id}</span>
                </div>
                <div className="text-slate-600">
                  {a.kind === "refund" && `₹${a.payload.amount_inr} on ${a.payload.order_id}${a.payload.payment_id ? ` (${a.payload.payment_id})` : ""}`}
                  {a.kind === "replacement" && `${a.payload.item} → ${a.payload.replacement_order_id}`}
                  {a.kind === "email" && `To ${a.payload.to}: “${a.payload.subject}”`}
                  {a.kind === "escalation" && String(a.payload.reason)}
                </div>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- small components

function TimelineItem({ item }: { item: Item }) {
  if (item.kind === "guardrail") {
    return item.flags.length ? (
      <Step icon="🛡️" title="Guardrail: suspicious instructions found in ticket" tone="rose">
        <ul className="list-inside list-disc text-sm">{item.flags.map((f, i) => <li key={i}>{f}</li>)}</ul>
        <p className="mt-1 text-xs">Money-moving tools are disabled for this run.</p>
      </Step>
    ) : (
      <Step icon="🛡️" title="Guardrail: no injection patterns found" tone="slate" />
    );
  }
  if (item.kind === "triage") {
    const t = item.triage;
    return (
      <Step icon="🏷️" title="Triage (fast model)" tone="slate">
        {t.error ? (
          <p className="text-sm text-slate-500">Skipped: {t.error}</p>
        ) : (
          <div className="flex flex-wrap gap-2 text-xs">
            {[t.category, `urgency: ${t.urgency}`, t.sentiment, t.order_id].filter(Boolean).map((x) => (
              <span key={String(x)} className="rounded-full bg-slate-100 px-2 py-0.5">{x}</span>
            ))}
            {t.injection_suspected && <span className="rounded-full bg-rose-100 px-2 py-0.5 text-rose-800">injection suspected</span>}
            <p className="w-full text-sm text-slate-600">{t.summary}</p>
          </div>
        )}
      </Step>
    );
  }
  if (item.kind === "thought") {
    return <Step icon="🤖" title={`Agent (step ${item.step})`} tone="violet"><p className="whitespace-pre-wrap text-sm">{item.text}</p></Step>;
  }
  const badge = {
    running: <span className="animate-pulse text-xs text-violet-600">running…</span>,
    needs_approval: <span className="text-xs text-amber-700">waiting for approval</span>,
    done: <span className="text-xs text-emerald-700">done</span>,
    error: <span className="text-xs text-rose-700">failed</span>,
    rejected: <span className="text-xs text-rose-700">rejected</span>,
  }[item.status];
  return (
    <Step icon="🔧" title={LABELS[item.name] ?? item.name} tone={item.status === "error" || item.status === "rejected" ? "rose" : "white"} right={badge}>
      <div className="mb-1 font-mono text-xs text-slate-400">
        {item.name}({Object.entries(item.args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ").slice(0, 160)})
      </div>
      {item.result !== undefined && <ToolResult name={item.name} result={item.result} isError={item.status === "error" || item.status === "rejected"} />}
    </Step>
  );
}

function Step({ icon, title, tone, right, children }: {
  icon: string; title: string; tone: "rose" | "slate" | "violet" | "white"; right?: React.ReactNode; children?: React.ReactNode;
}) {
  const tones = {
    rose: "border-rose-200 bg-rose-50",
    slate: "border-slate-200 bg-slate-50",
    violet: "border-violet-200 bg-violet-50",
    white: "border-slate-200 bg-white",
  };
  return (
    <div className={`rounded-lg border p-3 ${tones[tone]}`}>
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">{icon} {title}</div>
        {right}
      </div>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

function StatusPill({ status }: { status: Status }) {
  const map: Record<Status, [string, string]> = {
    waking: ["Connecting…", "bg-sky-100 text-sky-800"],
    offline: ["Offline", "bg-rose-100 text-rose-800"],
    idle: ["Ready", "bg-slate-100 text-slate-700"],
    running: ["Agent running", "bg-violet-100 text-violet-800"],
    waiting_approval: ["Waiting for you", "bg-amber-100 text-amber-800"],
    finished: ["Finished", "bg-emerald-100 text-emerald-800"],
    error: ["Error", "bg-rose-100 text-rose-800"],
    stopped: ["Stopped", "bg-slate-200 text-slate-700"],
  };
  const [label, cls] = map[status];
  return <span className={`rounded-full px-2 py-1 font-medium ${cls}`}>{label}</span>;
}

function TicketStatus({ status }: { status: Ticket["status"] }) {
  const cls = { open: "text-sky-600", resolved: "text-emerald-600", escalated: "text-amber-600" }[status];
  return <span className={`font-medium ${cls}`}>{status}</span>;
}

function Banner({ tone, children }: { tone: "sky" | "rose"; children: React.ReactNode }) {
  const cls = tone === "sky" ? "bg-sky-50 text-sky-800" : "bg-rose-50 text-rose-800";
  return <div className={`px-5 py-2 text-sm ${cls}`}>{children}</div>;
}

function CustomTicketForm({ customers, onSubmit }: {
  customers: Customer[]; onSubmit: (customerId: string, subject: string, body: string) => void;
}) {
  const [customerId, setCustomerId] = useState(customers[0]?.id ?? "C001");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  return (
    <form
      className="mb-3 space-y-2 rounded-lg border border-violet-200 bg-violet-50 p-3"
      onSubmit={(e) => { e.preventDefault(); if (subject && body) onSubmit(customerId, subject, body); }}
    >
      <select className="w-full rounded border p-1 text-sm" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
        {customers.map((c) => <option key={c.id} value={c.id}>{c.id} · {c.name}</option>)}
      </select>
      <input className="w-full rounded border p-1 text-sm" placeholder="Subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
      <textarea className="h-24 w-full rounded border p-1 text-sm" placeholder="Ticket text — mention an order id like O1002"
        value={body} onChange={(e) => setBody(e.target.value)} />
      <button className="w-full rounded bg-violet-600 py-1 text-sm font-medium text-white">Run agent</button>
    </form>
  );
}
