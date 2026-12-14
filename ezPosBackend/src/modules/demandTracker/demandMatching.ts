/**
 * Deterministic demand-name matching — no AI service, no npm dependency.
 *
 * Two layers, per the master prompt's matching rules:
 * 1. normalizeDemandKey — exact aggregation. Lowercase (Bangla folds
 *    correctly), NFKC-fold lookalikes, strip punctuation/symbols, collapse
 *    whitespace. The UNIQUE (business_id, normalized_key) constraint on
 *    product_demands makes this the duplicate-prevention core.
 * 2. suggestMatches — fuzzy candidates are SUGGESTIONS ONLY. Bigram Dice
 *    coefficient over a bounded candidate set fetched by ILIKE %token%
 *    (never a full-table scan). Nothing is auto-merged on this layer;
 *    merges are permission-gated workflow actions.
 */

const MAX_KEY_LENGTH = 120;

/** Unicode punctuation/symbol characters are stripped, letters/digits kept. */
const PUNCTUATION = /[\p{P}\p{S}]+/gu;

export function normalizeDemandKey(rawName: string): string {
  return rawName
    .normalize("NFKC")
    .toLowerCase()
    .replace(PUNCTUATION, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_KEY_LENGTH);
}

/** Distinct lowercase tokens, longest first — the ILIKE candidate anchors. */
export function nameTokens(rawName: string): string[] {
  const key = normalizeDemandKey(rawName);
  if (key.length === 0) return [];
  const tokens = [...new Set(key.split(" "))].filter((t) => t.length >= 3);
  return tokens.sort((a, b) => b.length - a.length).slice(0, 4);
}

function bigrams(value: string): Set<string> {
  const normalized = value.replace(/\s+/g, " ").trim();
  const grams = new Set<string>();
  for (let i = 0; i < normalized.length - 1; i += 1) {
    grams.add(normalized.slice(i, i + 2));
  }
  return grams;
}

/** Sørensen–Dice over character bigrams: 0 = disjoint, 1 = identical. */
export function similarity(a: string, b: string): number {
  const gramsA = bigrams(a);
  const gramsB = bigrams(b);
  if (gramsA.size === 0 || gramsB.size === 0) return 0;
  let overlap = 0;
  for (const gram of gramsA) {
    if (gramsB.has(gram)) overlap += 1;
  }
  return (2 * overlap) / (gramsA.size + gramsB.size);
}

/** Suggestions below this score are noise for a shop owner. */
export const SUGGESTION_MIN_SCORE = 0.55;

export interface SuggestableDemand {
  id: number;
  name: string;
  status: string;
  requestCount: number;
}

export interface MatchSuggestion extends SuggestableDemand {
  score: number;
}

/**
 * Score candidate demands against the incoming name. The caller supplies a
 * bounded candidate list (ILIKE by token); this function only ranks, so it
 * stays pure and unit-testable.
 */
export function rankCandidates(
  rawName: string,
  candidates: SuggestableDemand[],
  limit = 3,
): MatchSuggestion[] {
  const incoming = normalizeDemandKey(rawName);
  if (incoming.length === 0) return [];
  return candidates
    .map((candidate) => ({
      ...candidate,
      score: similarity(incoming, normalizeDemandKey(candidate.name)),
    }))
    .filter((c) => c.score >= SUGGESTION_MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
