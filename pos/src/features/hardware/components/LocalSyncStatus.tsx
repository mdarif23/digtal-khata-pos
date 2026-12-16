import { useEffect, useState } from "react";
import api from "../../../api/axios.js";
import { formatDateTime } from "@/features/reports/utils/reportUtils";

interface SyncStatusData {
  lanMode?: boolean;
  agentEnabled: boolean;
  pendingCount: number;
  delivery?: { oldestAgeSeconds?:number|null; queueReason?:string|null; stockDeferred?:boolean; customers?:number; mode:string; reason:string|null; outstanding:number; review:number; waiting:number; retryAt:string|null };
  streams: {
    stream: string;
    pending?: number;
    oldestAgeSeconds?: number;
    queueReason?: string;
    cursor: string | null;
    lastPushAt: string | null;
    lastPullAt: string | null;
    lastError: string | null;
    updatedAt: string | null;
  }[];
}

function waitingTime(seconds:number) {
  if (seconds<60) return "less than a minute";
  if (seconds<3600) return Math.floor(seconds/60)+" min";
  return Math.floor(seconds/3600)+" h "+Math.floor(seconds%3600/60)+" min";
}

/**
 * Local server sync card (multi-terminal Phase 2). Rendered on the
 * hardware settings page; meaningful only on a LAN server
 * (agentEnabled=true). On the cloud the endpoint reports agentEnabled
 * false and no streams — the card hides itself.
 */
export function LocalSyncStatus() {
  const [status, setStatus] = useState<SyncStatusData | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await api.get<{ data: SyncStatusData }>("/sync/status");
        if (!cancelled) {
          setUnavailable(false);
          const data = res.data.data;
          if (!data.lanMode && !data.agentEnabled && (data.streams?.length ?? 0) === 0) {
            setGone(true); // cloud deployment — nothing to show
          } else {
            setGone(false);
            setStatus(data);
          }
        }
      } catch {
        if (!cancelled) setUnavailable(true);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (gone) return null;
  if (unavailable) return <p role="status">Sync status unavailable. Keep pending receipts and check the connection.</p>;
  if (!status) return null;
  const age=status.delivery?.oldestAgeSeconds;
  const healthy = (!status.delivery || (status.delivery.mode === "events" && !status.delivery.stockDeferred && !status.delivery.review)) && status.agentEnabled && status.streams.some(s => s.lastPushAt) &&
    !status.streams.some(s => s.lastError);

  return (
    <div className="space-y-2 rounded-xl border border-slate-200 p-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="font-semibold">Local server sync</h3>
          <p className="text-sm text-slate-500">
            Cash sales use assigned stock. Credit requires cloud checkout. Keep pending receipts.
            {!healthy && " Sync needs attention. Check the connection or contact support."}
          </p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            healthy && status.pendingCount === 0
              ? "bg-emerald-50 text-emerald-700"
              : "bg-amber-50 text-amber-700"
          }`}
        >
          {healthy && status.pendingCount === 0
            ? "No pending sales"
            : `Pending: ${status.pendingCount}`}
        </span>
      </div>
      {status.delivery && <div className="space-y-1 text-sm" role="status">
        <p>{status.delivery.outstanding} uploads outstanding · {status.delivery.customers ?? 0} customer uploads · {status.delivery.waiting} waiting for customers · {status.delivery.review} need review</p>
        {age!=null && <p>Oldest upload waiting {waitingTime(age)}</p>}
        {status.delivery.queueReason && <p>{status.delivery.queueReason}</p>}
        {status.delivery.stockDeferred && <p>Stock refresh is on hold. Only verified assigned stock is available.</p>}
        {status.delivery.mode !== "events" && <p>{status.delivery.reason || "Uploads are on hold. Keep this server and its records intact."}</p>}
        {status.delivery.retryAt && Date.parse(status.delivery.retryAt)>Date.now() && <p>Retry after {formatDateTime(status.delivery.retryAt)}</p>}
      </div>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs uppercase tracking-wide text-slate-400">
          <tr>
            <th className="py-1">Stream</th>
            <th className="py-1">Last successful push</th>
            <th className="py-1">Last successful pull</th>
            <th className="py-1">Queue or error</th>
          </tr>
        </thead>
        <tbody>
          {status.streams.map((stream) => (
            <tr key={stream.stream} className="border-t border-slate-100">
              <td className="py-1.5 font-medium">{stream.stream}</td>
              <td className="py-1.5 text-slate-500">
                {stream.lastPushAt ? formatDateTime(stream.lastPushAt) : "—"}
              </td>
              <td className="py-1.5 text-slate-500">
                {stream.lastPullAt ? formatDateTime(stream.lastPullAt) : "—"}
              </td>
              <td className="py-1.5 text-rose-600">
                {stream.oldestAgeSeconds!=null && <div>{stream.pending} pending · oldest {waitingTime(stream.oldestAgeSeconds)}</div>}
                {stream.lastError ?? stream.queueReason ?? "—"}
              </td>
            </tr>
          ))}
          {status.streams.length === 0 ? (
            <tr>
              <td className="py-2 text-slate-400" colSpan={4}>
                No sync activity yet — waiting for the first sweep.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
