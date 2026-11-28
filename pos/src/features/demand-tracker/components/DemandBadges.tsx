import { StatusBadge } from "@/components/common/StatusBadge";
import {
  demandLevelLabel,
  demandLevelTone,
  demandStatusLabel,
  demandStatusTone,
} from "../lib/demand-format.js";
import type { DemandLevel, DemandStatus } from "../types/demand.types.js";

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
