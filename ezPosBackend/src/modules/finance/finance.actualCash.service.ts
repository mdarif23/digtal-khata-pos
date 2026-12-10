import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { SSLCOMMERZ_CLEARING_CODE, STEADFAST_CLEARING_CODE, todayForBusiness } from "../../services/ledger.js";
import type { Tx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { decimalToMinor as minor, formatMinor as money } from "../../utils/money.js";

function totals(inflow: bigint, outflow: bigint) {
  return { inflow: money(inflow), outflow: money(outflow), net: money(inflow - outflow) };
}

async function cashContext(tx: Tx, businessId: number) {
  const [business] = await tx.select({ currency: businesses.currency, activatedAt: businesses.ledgerActivatedAt })
    .from(businesses).where(eq(businesses.id, businessId));
  if (!business) throw new NotFoundError("Business not found.");
  const [opening] = business.activatedAt ? await tx.select({ date: journalEntries.entryDate })
    .from(journalEntries).where(and(eq(journalEntries.businessId, businessId), eq(journalEntries.sourceType, "opening"),
      eq(journalEntries.sourceId, businessId), eq(journalEntries.status, "posted"))) : [];
  return { currency: business.currency, today: await todayForBusiness(tx, businessId), openingDate: opening?.date ?? null };
}

type CashGl = {
  id: number;
  code: string;
  name: string;
  isCash: boolean;
  closing: string;
  prior: string;
  inflow: string;
  outflow: string;
  openingMovement: string;
};

function cashGlBalances(tx: Tx, businessId: number, from: string, to: string) {
  return tx.execute<CashGl>(sql`
    WITH eligible AS (
      SELECT id, code, name, is_cash FROM chart_of_accounts
      WHERE business_id = ${businessId}
        AND (is_cash OR (is_system AND code IN (${SSLCOMMERZ_CLEARING_CODE}, ${STEADFAST_CLEARING_CODE})))
    ), movement AS (
      SELECT l.account_id,
        sum(l.debit - l.credit) AS closing,
        sum(l.debit - l.credit) FILTER (WHERE j.entry_date < ${from}::date) AS prior,
        sum(l.debit) FILTER (WHERE j.entry_date >= ${from}::date AND j.source_type IS DISTINCT FROM 'opening') AS inflow,
        sum(l.credit) FILTER (WHERE j.entry_date >= ${from}::date AND j.source_type IS DISTINCT FROM 'opening') AS outflow,
        sum(l.debit - l.credit) FILTER (WHERE j.entry_date >= ${from}::date AND j.source_type = 'opening') AS opening_movement
      FROM eligible g
      JOIN journal_entry_lines l ON l.account_id = g.id AND l.business_id = ${businessId}
      JOIN journal_entries j ON j.id = l.entry_id AND j.business_id = l.business_id
      WHERE j.status IN ('posted', 'reversed') AND j.entry_date <= ${to}::date
      GROUP BY l.account_id
    )
    SELECT g.id, g.code, g.name, g.is_cash AS "isCash",
      coalesce(m.closing, 0)::text AS closing, coalesce(m.prior, 0)::text AS prior,
      coalesce(m.inflow, 0)::text AS inflow, coalesce(m.outflow, 0)::text AS outflow,
      coalesce(m.opening_movement, 0)::text AS "openingMovement"
    FROM eligible g LEFT JOIN movement m ON m.account_id = g.id ORDER BY g.name, g.id
  `).then((result) => result.rows);
}

type AccountBinding = {
  id: number;
  glAccountId: number;
  name: string;
  type: "cash" | "bank" | "mfs";
  currency: string;
  active: boolean;
  restriction: string | null;
  checkedOn: string | null;
  checkedBalance: string | null;
  observedBalance: string | null;
  ledgerAtCheck: string;
  hasOpeningEvidence: boolean;
};

async function cashAccountBindings(tx: Tx, businessId: number, asOf: string | null) {
  const result = await tx.execute<AccountBinding>(sql`
    SELECT a.id, a.gl_account_id AS "glAccountId", a.name, a.type, a.currency, a.is_active AS active,
      a.restricted_amount::text AS restriction, evidence.as_of::text AS "checkedOn",
      evidence.recorded_balance::text AS "checkedBalance", evidence.observed_balance::text AS "observedBalance",
      coalesce(ledger.balance, 0)::text AS "ledgerAtCheck",
      EXISTS (SELECT 1 FROM payment_account_checks o WHERE o.business_id = a.business_id
        AND o.payment_account_id = a.id AND o.kind = 'opening' AND o.as_of <= ${asOf}::date) AS "hasOpeningEvidence"
    FROM payment_accounts a
    LEFT JOIN LATERAL (
      SELECT c.as_of, c.recorded_balance, c.observed_balance FROM payment_account_checks c
      WHERE c.business_id = a.business_id AND c.payment_account_id = a.id AND c.as_of <= ${asOf}::date
      ORDER BY c.as_of DESC, c.id DESC LIMIT 1
    ) evidence ON true
    LEFT JOIN LATERAL (
      SELECT sum(l.debit - l.credit) AS balance FROM journal_entry_lines l
      JOIN journal_entries j ON j.id = l.entry_id AND j.business_id = l.business_id
      WHERE l.business_id = a.business_id AND l.account_id = a.gl_account_id
        AND j.entry_date <= evidence.as_of AND j.status IN ('posted', 'reversed')
    ) ledger ON evidence.as_of IS NOT NULL
    WHERE a.business_id = ${businessId}
    ORDER BY a.id
  `);
  const byGl = new Map<number, AccountBinding[]>();
  for (const row of result.rows) {
    const accounts = byGl.get(row.glAccountId) ?? [];
    accounts.push(row);
    byGl.set(row.glAccountId, accounts);
  }
  return byGl;
}

function reconcileStatus(account: AccountBinding) {
  if (account.checkedBalance === null || account.observedBalance === null) return "unverified";
  if (minor(account.checkedBalance) !== minor(account.ledgerAtCheck)) return "ledger_changed";
  return minor(account.checkedBalance) === minor(account.observedBalance) ? "matched" : "difference";
}

function accountIdentity(gl: CashGl, links: AccountBinding[]) {
  const individual = links.length === 1 ? links[0] : undefined;
  return {
    glAccountId: gl.id,
    name: individual?.name ?? gl.name,
    paymentAccountId: individual?.id ?? null,
    linkedAccountNames: links.map((account) => account.name),
    attribution: individual ? "individual" as const : links.length ? "shared_gl" as const : "unmapped_gl" as const,
  };
}

export function getCashPosition(businessId: number, executor?: Tx) {
  const read = async (tx: Tx) => {
    const { currency, today, openingDate } = await cashContext(tx, businessId);
    const base = { asOf: today, openingDate, currency };
    if (!openingDate || openingDate > today) {
      return { ...base, status: "unavailable" as const, recordedCash: null, availableCash: null, restrictedCash: null, clearing: [], accounts: [] };
    }

    const [ledger, bindings] = await Promise.all([
      cashGlBalances(tx, businessId, openingDate, today),
      cashAccountBindings(tx, businessId, today),
    ]);
    let recorded = 0n;
    let available = 0n;
    let restricted = 0n;
    let currencyMismatch = false;
    let liquidityIncomplete = false;
    const accounts = ledger.filter((gl) => gl.isCash).map((gl) => {
      const links = bindings.get(gl.id) ?? [];
      const identity = accountIdentity(gl, links);
      const account = links.length === 1 ? links[0] : undefined;
      const balance = minor(gl.closing);
      const foreign = links.some((link) => link.currency !== currency);
      const restriction = account && account.restriction !== null ? minor(account.restriction) : null;
      const estimationKnown = Boolean(account?.active) && !foreign && (restriction !== null || balance === 0n);
      const spendable = estimationKnown ? balance - (restriction ?? 0n) : null;
      const immediatelyAvailable = spendable === null ? null : spendable > 0n ? spendable : 0n;

      if (foreign && balance !== 0n) currencyMismatch = true;
      if (balance !== 0n && (!account || (account.active && !estimationKnown))) liquidityIncomplete = true;
      if (!foreign) recorded += balance;
      if (!foreign && account?.active) restricted += restriction ?? 0n;
      available += immediatelyAvailable ?? 0n;

      return {
        ...identity,
        currency: account?.currency ?? (foreign ? null : currency),
        active: account?.active ?? null,
        recordedBalance: foreign && !account ? null : money(balance),
        availableBalance: immediatelyAvailable === null ? null : money(immediatelyAvailable),
        restrictedBalance: restriction === null ? null : money(restriction),
        openingEvidence: Boolean(account?.hasOpeningEvidence),
        checkDate: account?.checkedOn ?? null,
        checkStatus: account ? reconcileStatus(account) : null,
        observedBalance: account?.observedBalance === null || !account ? null : money(minor(account.observedBalance)),
        flags: {
          unknownRestriction: Boolean(account?.active) && restriction === null && balance !== 0n,
          negativeBalance: balance < 0n,
          restrictionExceedsBalance: restriction !== null && restriction > 0n && restriction > balance,
          currencyMismatch: foreign,
        },
      };
    });
    return {
      ...base, status: "recorded" as const, accounts,
      recordedCash: currencyMismatch ? null : money(recorded),
      restrictedCash: currencyMismatch || liquidityIncomplete ? null : money(restricted),
      availableCash: currencyMismatch || liquidityIncomplete ? null : money(available),
      clearing: ledger.filter((gl) => !gl.isCash && minor(gl.closing) !== 0n)
        .map((gl) => ({ code: gl.code, name: gl.name, netBalance: money(minor(gl.closing)) })),
    };
  };
  return executor ? read(executor) : db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

type MovementRow = {
  day: string;
  category: "operating" | "investing" | "financing" | "unclassified";
  source: string;
  inflow: string;
  outflow: string;
  entries: number;
};

export function actualMovements(tx: Tx, businessId: number, from: string, to: string, includeOpening = false) {
  return tx.execute<MovementRow>(sql`
    WITH entry_cash AS (
      SELECT j.entry_date AS day, coalesce(j.source_type, 'manual') AS source,
        coalesce(original.source_type, j.source_type) AS movement_source,
        CASE WHEN j.cash_flow_category = 'none' THEN 'unclassified' ELSE j.cash_flow_category::text END AS category,
        coalesce(sum(l.debit) FILTER (WHERE a.is_cash), 0) AS inflow,
        coalesce(sum(l.credit) FILTER (WHERE a.is_cash), 0) AS outflow,
        bool_and(a.is_cash) AS cash_only
      FROM journal_entries j
      JOIN journal_entry_lines l ON l.entry_id = j.id AND l.business_id = j.business_id
      JOIN chart_of_accounts a ON a.id = l.account_id AND a.business_id = l.business_id
      LEFT JOIN journal_entries original ON original.id = j.reversal_of_entry_id AND original.business_id = j.business_id
      WHERE j.business_id = ${businessId} AND j.status IN ('posted', 'reversed')
        AND j.entry_date BETWEEN ${from}::date AND ${to}::date
        AND (${includeOpening} OR j.source_type IS DISTINCT FROM 'opening')
        AND j.source_type IS DISTINCT FROM 'payment_account_transfer'
        AND original.source_type IS DISTINCT FROM 'payment_account_transfer'
      GROUP BY j.id, original.id
    )
    SELECT day::text AS day, source, category,
      sum(CASE WHEN movement_source = 'sslcommerz_payout' THEN greatest(inflow - outflow, 0) ELSE inflow END)::text AS inflow,
      sum(CASE WHEN movement_source = 'sslcommerz_payout' THEN greatest(outflow - inflow, 0) ELSE outflow END)::text AS outflow,
      count(*)::int AS entries
    FROM entry_cash WHERE (inflow <> 0 OR outflow <> 0) AND NOT (cash_only AND inflow = outflow)
    GROUP BY day, source, category ORDER BY day, source, category
  `).then((result) => result.rows);
}

export function getActualCashFlow(businessId: number, requestedFrom?: string, requestedTo?: string, executor?: Tx) {
  const read = async (tx: Tx) => {
    const { currency, today, openingDate } = await cashContext(tx, businessId);
    const from = requestedFrom ?? `${today.slice(0, 7)}-01`;
    const to = requestedTo ?? today;
    if (from > to) throw new BadRequestError("The start date must be on or before the end date.");
    const effectiveTo = to < today ? to : today;
    const base = { currency, openingDate, requestedRange: { from, to } };
    if (!openingDate || openingDate > effectiveTo || from > effectiveTo) {
      return { ...base, status: "unavailable" as const, report: null, reason: !openingDate ? "ledger_unopened" : "outside_coverage" };
    }
    const effectiveFrom = from < openingDate ? openingDate : from;
    const [ledger, bindings, movement] = await Promise.all([
      cashGlBalances(tx, businessId, effectiveFrom, effectiveTo),
      cashAccountBindings(tx, businessId, null),
      actualMovements(tx, businessId, effectiveFrom, effectiveTo),
    ]);
    const cash = ledger.filter((gl) => gl.isCash);
    if (cash.some((gl) => (minor(gl.closing) !== 0n || minor(gl.prior) !== 0n || minor(gl.inflow) !== 0n || minor(gl.outflow) !== 0n) &&
      bindings.get(gl.id)?.some((account) => account.currency !== currency))) {
      return { ...base, status: "unavailable" as const, report: null, reason: "mixed_currency" };
    }
    const categoryTotals = {
      operating: [0n, 0n], investing: [0n, 0n], financing: [0n, 0n], unclassified: [0n, 0n],
    } satisfies Record<MovementRow["category"], [bigint, bigint]>;
    const sources = new Map<string, { source: string; category: MovementRow["category"]; inflow: bigint; outflow: bigint }>();
    const daily = new Map<string, { inflow: bigint; outflow: bigint }>();
    let inflow = 0n;
    let outflow = 0n;
    let unclassifiedEntries = 0;
    for (const row of movement) {
      const received = minor(row.inflow);
      const paid = minor(row.outflow);
      if (received === 0n && paid === 0n) continue;
      inflow += received;
      outflow += paid;
      if (row.category === "unclassified") unclassifiedEntries += row.entries;
      categoryTotals[row.category][0] += received;
      categoryTotals[row.category][1] += paid;
      const key = `${row.category}:${row.source}`;
      const source = sources.get(key) ?? { source: row.source, category: row.category, inflow: 0n, outflow: 0n };
      source.inflow += received;
      source.outflow += paid;
      sources.set(key, source);
      const day = daily.get(row.day) ?? { inflow: 0n, outflow: 0n };
      day.inflow += received;
      day.outflow += paid;
      daily.set(row.day, day);
    }
    const prior = cash.reduce((sum, gl) => sum + minor(gl.prior), 0n);
    const openingMovement = cash.reduce((sum, gl) => sum + minor(gl.openingMovement), 0n);
    const opening = prior + openingMovement;
    const closing = cash.reduce((sum, gl) => sum + minor(gl.closing), 0n);
    return {
      ...base, status: "recorded" as const, reason: null,
      report: {
        range: { from: effectiveFrom, to: effectiveTo },
        totals: totals(inflow, outflow),
        byCategory: {
          operating: totals(...categoryTotals.operating), investing: totals(...categoryTotals.investing),
          financing: totals(...categoryTotals.financing), unclassified: totals(...categoryTotals.unclassified),
        },
        bySource: [...sources.values()].map((row) => ({ sourceType: row.source, category: row.category, ...totals(row.inflow, row.outflow) })),
        series: [...daily.entries()].map(([date, row]) => ({ date, ...totals(row.inflow, row.outflow) })),
        accounts: cash.map((gl) => ({
          ...accountIdentity(gl, bindings.get(gl.id) ?? []),
          openingBalance: money(minor(gl.prior) + minor(gl.openingMovement)),
          closingBalance: money(minor(gl.closing)),
          ...totals(minor(gl.inflow), minor(gl.outflow)),
        })),
        reconciliation: {
          openingBalance: money(opening), initialOpening: money(openingMovement), closingBalance: money(closing),
          difference: money(closing - opening - inflow + outflow),
        },
        quality: { unclassifiedEntries, startsBeforeLedger: from < effectiveFrom, endsAfterToday: effectiveTo < to },
      },
    };
  };
  return executor ? read(executor) : db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}
