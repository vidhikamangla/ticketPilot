// Generative UI: each tool's result is rendered as a purpose-built card
// (order card, shipment timeline, payments table...) instead of raw JSON.

/* eslint-disable @typescript-eslint/no-explicit-any */
const inr = (n: number) => `₹${Number(n).toLocaleString("en-IN")}`;
const shortDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "—";

function Badge({ children, tone = "slate" }: { children: React.ReactNode; tone?: string }) {
  const tones: Record<string, string> = {
    slate: "bg-slate-100 text-slate-700",
    green: "bg-emerald-100 text-emerald-800",
    red: "bg-rose-100 text-rose-800",
    amber: "bg-amber-100 text-amber-800",
    violet: "bg-violet-100 text-violet-800",
  };
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${tones[tone]}`}>{children}</span>;
}

export function ToolResult({ name, result, isError }: { name: string; result: any; isError?: boolean }) {
  if (isError) {
    return <p className="rounded-md bg-rose-50 p-2 text-sm text-rose-800">{String(result)}</p>;
  }
  if (typeof result !== "object" || result === null) {
    return <p className="text-sm text-slate-600">{String(result)}</p>;
  }

  switch (name) {
    case "get_customer":
      return (
        <div className="text-sm">
          <div className="flex items-center gap-2">
            <b>{result.name}</b>
            <Badge tone={result.tier === "gold" ? "amber" : "slate"}>{result.tier}</Badge>
          </div>
          <div className="text-slate-500">{result.email} · orders: {result.order_ids?.join(", ")}</div>
          {result.notes && <div className="mt-1 text-slate-600">📝 {result.notes}</div>}
        </div>
      );
    case "get_order":
      return (
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
          <div className="col-span-2 font-medium">{result.item}</div>
          <div>{inr(result.amount_inr)}</div>
          <div><Badge tone="violet">{result.status}</Badge></div>
          <div className="text-slate-500">Ordered {shortDate(result.placed_at)}</div>
          <div className="text-slate-500">Delivered {shortDate(result.delivered_at)}</div>
          <div className="col-span-2 text-slate-500">
            {result.days_since_delivery != null ? `${result.days_since_delivery} days since delivery` : "not delivered"}
          </div>
        </div>
      );
    case "track_shipment":
      return (
        <div className="text-sm">
          <div className="mb-1 flex gap-2">
            {result.carrier} · {result.tracking_no}
            <Badge tone={result.status === "lost" ? "red" : result.status === "delivered" ? "green" : "amber"}>
              {result.status}
            </Badge>
          </div>
          <ol className="border-l-2 border-slate-200 pl-3">
            {result.events?.map((e: any, i: number) => (
              <li key={i} className="text-slate-600">
                <span className="text-slate-400">{shortDate(e.at)}</span> — {e.event}
              </li>
            ))}
          </ol>
        </div>
      );
    case "get_payments":
      return (
        <table className="w-full text-left text-sm">
          <tbody>
            {result.payments?.map((p: any) => (
              <tr key={p.id} className="border-b border-slate-100">
                <td className="py-0.5 font-mono">{p.id}</td>
                <td>{inr(p.amount_inr)}</td>
                <td><Badge tone={p.status === "captured" ? "green" : "slate"}>{p.status}</Badge></td>
                <td className="text-slate-500">{shortDate(p.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    case "search_policy":
      return (
        <div className="space-y-1 text-sm">
          {result.results?.map((r: any, i: number) => (
            <details key={i} className="rounded bg-slate-50 p-2">
              <summary className="cursor-pointer">
                <b>{r.title}</b> <span className="text-slate-400">· {r.source} · score {r.score}</span>
              </summary>
              <p className="mt-1 text-slate-600">{r.text}</p>
            </details>
          ))}
        </div>
      );
    default:
      return (
        <p className="rounded-md bg-emerald-50 p-2 text-sm text-emerald-800">
          ✓ {Object.entries(result).filter(([k]) => k !== "ok").map(([k, v]) => `${k}: ${String(v)}`).join(" · ")}
        </p>
      );
  }
}
