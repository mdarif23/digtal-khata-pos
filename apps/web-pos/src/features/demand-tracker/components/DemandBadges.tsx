import { StatusBadge } from "@/components/common/StatusBadge";
import {
  demandLevelLabel,
  demandLevelTone,
  demandStatusLabel,
  demandStatusTone,
  trendGlyph,
  trendLabel,
  trendTone,
} from "../lib/demand-format.js";
import type { DemandLevel, DemandStatus, DemandTrend } from "../types/demand.types.js";

/** Workflow status chip — separate from demand level by design. */
export function DemandStatusBadge({ status }: { status: DemandStatus }) {
  return (
    <StatusBadge tone={demandStatusTone(status)}>
      {demandStatusLabel(status)}
    </StatusBadge>
  );
}

/** Demand level chip (computed from thresholds at read time). */
export function DemandLevelBadge({ level }: { level: DemandLevel }) {
  return (
    <StatusBadge tone={demandLevelTone(level)} dot={false}>
      {demandLevelLabel(level)}
    </StatusBadge>
  );
}

/** Phase 6 trend chip — trailing 14d vs prior 14d request direction. */
export function TrendBadge({ trend }: { trend: DemandTrend }) {
  return (
    <StatusBadge tone={trendTone(trend)} dot={false}>
      {trendGlyph(trend)} {trendLabel(trend)}
    </StatusBadge>
  );
}
