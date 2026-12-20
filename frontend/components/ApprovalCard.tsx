"use client";
// Human-in-the-loop: the agent is paused (LangGraph interrupt) until the rep decides.
import { useState } from "react";
import type { ToolCall } from "@/lib/api";

const LABELS: Record<string, string> = {
  issue_refund: "💸 Issue refund",
  create_replacement: "📦 Ship replacement",
  send_customer_email: "✉️ Email customer",
  get_customer: "Look up customer",
  get_order: "Look up order",
  track_shipment: "Track shipment",
  get_payments: "Check payments",
  search_policy: "Search policy",
  escalate_to_human: "Escalate to human",
  save_customer_note: "Save customer note",
};

export function ApprovalCard({
  actions,
  disabled,
  onDecide,
}: {
  actions: ToolCall[];
  disabled: boolean;
  onDecide: (decision: "approve" | "reject", feedback?: string) => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [rejecting, setRejecting] = useState(false);

  return (
    <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-4 shadow-sm">
      <h3 className="font-semibold text-amber-900">⏸ Approval needed before the agent continues</h3>
      <p className="mb-3 text-sm text-amber-800">These actions affect the customer. Nothing runs until you approve.</p>
      <ul className="space-y-2">
        {actions.map((a) => (
          <li key={a.id} className="rounded-lg bg-white p-3 text-sm">
            <div className="font-medium">{LABELS[a.name] ?? a.name}</div>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 text-slate-600">
              {Object.entries(a.args).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-slate-400">{k}</dt>
                  <dd className="whitespace-pre-wrap">{k === "amount_inr" ? `₹${v}` : String(v)}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>

      {rejecting ? (
        <div className="mt-3 space-y-2">
          <textarea
            className="w-full rounded-md border border-amber-300 p-2 text-sm"
            placeholder="Tell the agent what to do instead (e.g. 'Offer a refund instead of a replacement')"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
          />
          <div className="flex gap-2">
            <button disabled={disabled} onClick={() => onDecide("reject", feedback)}
              className="rounded-md bg-rose-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
              Send rejection
            </button>
            <button onClick={() => setRejecting(false)} className="px-3 py-1.5 text-sm text-slate-600">Cancel</button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex gap-2">
          <button disabled={disabled} onClick={() => onDecide("approve")}
            className="rounded-md bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50">
            Approve
          </button>
          <button disabled={disabled} onClick={() => setRejecting(true)}
            className="rounded-md border border-rose-300 bg-white px-4 py-1.5 text-sm font-medium text-rose-700 disabled:opacity-50">
            Reject…
          </button>
        </div>
      )}
    </div>
  );
}

export { LABELS };
