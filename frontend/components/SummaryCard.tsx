// Renders the ResolutionSummary (Pydantic structured output from the backend).
import type { Summary } from "@/lib/api";

const OUTCOME: Record<Summary["outcome"], string> = {
  resolved: "bg-emerald-600",
  escalated: "bg-amber-500",
  denied: "bg-slate-600",
  needs_info: "bg-sky-600",
};

export function SummaryCard({ summary }: { summary: Summary }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex items-center gap-2">
        <h3 className="font-semibold">Resolution</h3>
        <span className={`rounded-full px-2 py-0.5 text-xs font-semibold uppercase text-white ${OUTCOME[summary.outcome]}`}>
          {summary.outcome.replace("_", " ")}
        </span>
      </div>
      {summary.actions_taken.length > 0 && (
        <ul className="mb-3 list-inside list-disc text-sm">
          {summary.actions_taken.map((a, i) => <li key={i}>{a}</li>)}
        </ul>
      )}
      {summary.customer_reply && (
        <div className="mb-3">
          <div className="text-xs font-medium uppercase text-slate-400">Reply to customer</div>
          <p className="whitespace-pre-wrap rounded-md bg-slate-50 p-3 text-sm">{summary.customer_reply}</p>
        </div>
      )}
      <div className="text-xs font-medium uppercase text-slate-400">Internal note</div>
      <p className="text-sm text-slate-700">{summary.internal_note}</p>
      {summary.follow_ups.length > 0 && (
        <>
          <div className="mt-2 text-xs font-medium uppercase text-slate-400">Follow-ups</div>
          <ul className="list-inside list-disc text-sm">{summary.follow_ups.map((f, i) => <li key={i}>{f}</li>)}</ul>
        </>
      )}
    </div>
  );
}
