interface LeadTimeObservation {
  firstDays: number;
  fullDays: number | null;
  late: boolean | null;
}

function validDays(days: number | null): days is number {
  return days !== null && Number.isInteger(days) && days >= 0 && days <= 365;
}

export function sampleStandardDeviation(values: number[], mean: number) {
  return values.length > 1 ? Math.hypot(...values.map((value) => (value - mean) / Math.sqrt(values.length - 1))) : null;
}

function summarize(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const count = sorted.length;
  const mean = count ? sorted.reduce((sum, value) => sum + value, 0) / count : null;
  return {
    samples: count,
    mean,
    median: count ? (sorted[Math.floor((count - 1) / 2)]! + sorted[Math.floor(count / 2)]!) / 2 : null,
    standardDeviation: mean === null ? null : sampleStandardDeviation(sorted, mean),
  };
}

export function calculateLeadTime(
  supplierId: number | null, configuredDays: number | null, observations: LeadTimeObservation[],
) {
  const valid = observations.filter(({ firstDays }) => validDays(firstDays));
  const completed = valid.filter(({ firstDays, fullDays }) => validDays(fullDays) && fullDays >= firstDays);
  const first = summarize(valid.map(({ firstDays }) => firstDays));
  const full = summarize(completed.map(({ fullDays }) => fullDays!));
  const promised = completed.filter(({ late }) => late !== null);
  const lateReceipts = promised.filter(({ late }) => late).length;
  const useHistory = full.samples >= 3 && full.median !== null;
  return {
    supplierId,
    source: useHistory ? "historical" as const : validDays(configuredDays) ? "configured" as const : "unknown" as const,
    days: useHistory ? Math.ceil(full.median!) : validDays(configuredDays) ? configuredDays : null,
    first,
    full,
    partialOrUnverifiedFullSamples: valid.length - completed.length,
    promisedSamples: promised.length,
    lateReceipts,
    lateRate: promised.length ? lateReceipts / promised.length : null,
  };
}
