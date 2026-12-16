export const stockSections = {
  stock: "On hand",
  orders: "Purchase orders",
  balances: "Supplier dues",
  counts: "Count approvals",
  transfers: "Transfers",
};
export const stockActions = {
  receive: "Receive purchase",
  supplierReturn: "Return to supplier",
  count: "Submit count",
  approve: "Approve count",
  adjust: "Adjust stock",
  transfer: "Draft transfer",
  reserve: "Reserve stock",
  ship: "Ship reserved units",
  accept: "Receive transfer",
};
export type StockAction = keyof typeof stockActions;
export type StockSection = keyof typeof stockSections;
export type StockMenu = {
  locations: { id: number; name: string }[];
  sections: StockSection[];
};
export type StockRow = {
  id: number;
  tag: string;
  name: string;
  detail: string;
  tracking: string;
  factor: number;
  actions: StockAction[];
};
type StockKind = "lost" | "damaged" | "found" | "count_correction";
export type StockWrite = {
  action: StockAction;
  id: number;
  tag: string;
  quantity?: number;
  kind?: StockKind;
  reason?: string;
  batch?: string;
  expiry?: string;
  serials?: string[];
  destination?: number;
};
type Pending = {
  action: StockAction;
  id: number;
  key: string;
  quantity?: number;
};
export type StockReceipt = {
  action: StockAction | "cancelled";
  key: string;
  status: string;
  id?: number;
  document?: number;
  variant?: number;
  before?: number;
  after?: number;
  delta?: number;
  due?: number;
  credit?: number;
  landedCost?: { amount: number };
};
export type StockHistory = { pending?: Pending; last?: StockReceipt };
export function stockJournal(
  read: () => StockHistory,
  save: (h: StockHistory) => void,
) {
  const invalid = () =>
    Error("Check the original stock action before continuing.");
  function clear() {
    if (read().pending) throw invalid();
  }
  function start({ action, id, key, quantity }: StockWrite & { key: string }) {
    const { pending, last } = read();
    if (
      pending ||
      !Object.hasOwn(stockActions, action) ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !key
    )
      throw invalid();
    save({
      ...(last && { last }),
      pending: { action, id, key, ...(quantity !== undefined && { quantity }) },
    });
  }
  function resolve(r: StockReceipt, recover: boolean) {
    const p = read().pending;
    if (!p || !r || p.key !== r.key || !r.status) throw invalid();
    if (r.action === "cancelled") {
      if (!recover) throw invalid();
    } else {
      if (
        p.action !== r.action ||
        p.id !== r.id ||
        !r.document ||
        !r.variant ||
        !Number.isFinite(r.before) ||
        !Number.isFinite(r.after) ||
        !Number.isFinite(r.delta) ||
        Math.abs(r.after! - r.before! - r.delta!) > 1e-6
      )
        throw invalid();
      if (
        (["transfer", "reserve", "count"].includes(p.action) &&
          r.delta !== 0) ||
        (p.action === "adjust" && p.quantity !== r.after) ||
        (p.action === "accept" && p.quantity !== r.delta) ||
        (p.action === "receive" && r.delta! <= 0) ||
        (["supplierReturn", "ship"].includes(p.action) && r.delta! >= 0)
      )
        throw invalid();
    }
    save({ last: r });
  }
  function reject(key: string) {
    const { pending, last } = read();
    if (pending?.key !== key) throw invalid();
    save(last ? { last } : {});
  }
  return { read, start, clear, resolve, reject };
}
export function stockSummary(r: StockReceipt) {
  return [
    r.status,
    r.document && "Document #" + r.document,
    r.variant && "Variant #" + r.variant,
    r.delta != null && "On hand " + r.before + " → " + r.after,
    r.due != null && "Due " + Number(r.due).toFixed(2),
    r.credit != null && "Credit " + Number(r.credit).toFixed(2),
    r.landedCost?.amount ? "Landed cost change " + r.landedCost.amount : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
export type StockDraft = {
  action: StockAction;
  row: StockRow;
  values: Record<string, string>;
};
type Field = { key: string; label: string; choices?: [string, string][] };
export function stockFields(
  { action: a, row }: StockDraft,
  menu: StockMenu,
): Field[] {
  if (a === "approve" || a === "reserve" || a === "ship") return [];
  const units =
    row.factor !== 1
      ? "Quantity in packs of " + row.factor
      : "Quantity in base units";
  const fields: Field[] = [
    {
      key: "quantity",
      label:
        a === "adjust"
          ? "New on-hand quantity"
          : a === "count"
            ? "Counted units"
            : units,
    },
  ];
  if (a === "adjust")
    fields.push({
      key: "kind",
      label: "Reason category",
      choices: [
        ["lost", "Lost"],
        ["damaged", "Damaged"],
        ["found", "Found"],
        ["count_correction", "Count correction"],
      ],
    });
  if (a === "transfer")
    fields.push({
      key: "destination",
      label: "Destination",
      choices: menu.locations.map((l) => [String(l.id), l.name]),
    });
  if (row.tracking === "batch" && (a === "receive" || a === "count")) {
    fields.push({ key: "batch", label: "Batch number" });
    if (a === "receive")
      fields.push({ key: "expiry", label: "Expiry (YYYY-MM-DD)" });
  }
  if (row.tracking === "serial")
    fields.push({ key: "serials", label: "Serials separated by commas" });
  if (["transfer", "adjust", "count", "supplierReturn"].includes(a))
    fields.push({ key: "reason", label: "Reason" });
  return fields;
}
export function stockCommand(d: StockDraft, menu: StockMenu): StockWrite {
  const { action, row, values: v } = d;
  if (!row.actions.includes(action)) throw Error("Refresh this item.");
  const w: StockWrite = { id: row.id, tag: row.tag, action };
  for (const { key, label, choices } of stockFields(d, menu)) {
    const value = v[key]?.trim() || "";
    if (
      (!value && key !== "serials") ||
      (key !== "serials" && value.length > 100) ||
      (choices && !choices.some(([id]) => id === value))
    )
      throw Error("Check " + label.toLowerCase() + ".");
  }
  if (action === "approve" || action === "reserve" || action === "ship")
    return w;
  const quantity = Number(v.quantity);
  if (
    !/^\d+$/.test(v.quantity ?? "") ||
    quantity > 999999 ||
    (!quantity && action !== "adjust" && action !== "count")
  )
    throw Error("Enter a whole quantity.");
  w.quantity = quantity;
  if (["transfer", "adjust", "count", "supplierReturn"].includes(action)) {
    w.reason = v.reason!.trim();
    if (w.reason.length < 3)
      throw Error("Enter a reason of at least three characters.");
  }
  if (action === "adjust") w.kind = v.kind as StockKind;
  else if (action === "transfer") w.destination = Number(v.destination);
  else {
    w.serials = v.serials?.trim()
      ? v.serials.split(",").map((s) => s.trim())
      : [];
    if (
      row.tracking === "serial" &&
      (w.serials.length !== quantity * row.factor ||
        w.serials.some((s) => !s || s.length > 100) ||
        new Set(w.serials).size !== w.serials.length ||
        w.serials.length > 500)
    )
      throw Error("Enter one unique serial for each base unit, up to 500.");
    if (action === "receive" || action === "count")
      w.batch = v.batch?.trim() ?? "";
    if (action === "receive") {
      w.expiry = v.expiry?.trim() ?? "";
      if (w.expiry && !/^\d{4}-\d\d-\d\d$/.test(w.expiry))
        throw Error("Check the expiry date.");
    }
  }
  return w;
}
export type StockClient = {
  local: () => Promise<StockHistory>;
  menu: () => Promise<StockMenu>;
  list: (
    section: StockSection,
    query: string,
    after: number,
  ) => Promise<StockRow[]>;
  write: (cmd: StockWrite) => Promise<StockReceipt>;
  recover: (key: string) => Promise<StockReceipt>;
};
// Both installed screens drive the same draft, review and recovery sequence.
export class StockPanel {
  busy = false;
  error = "";
  history: StockHistory = {};
  options: StockMenu = { sections: [], locations: [] };
  section: StockSection | undefined;
  query = "";
  rows: StockRow[] | undefined;
  draft: StockDraft | undefined;
  review: StockWrite | undefined;
  private api: StockClient;
  private update: () => void;
  constructor(api: StockClient, update: () => void) {
    this.api = api;
    this.update = update;
  }
  async run(task: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.update();
    try {
      await task();
    } catch (e) {
      this.error =
        e instanceof Error ? e.message : "Reconnect to the register.";
    } finally {
      this.busy = false;
      this.update();
    }
  }
  open() {
    return this.run(async () => {
      this.history = await this.api.local();
      if (!this.history.pending) this.options = await this.api.menu();
    });
  }
  search(query: string) {
    this.query = query;
    this.rows = undefined;
    this.update();
  }
  choose(section: StockSection) {
    this.section = section;
    this.search("");
    this.error = "";
  }
  find(after = 0) {
    return this.run(async () => {
      if (this.section)
        this.rows = await this.api.list(this.section, this.query.trim(), after);
    });
  }
  edit(draft?: StockDraft) {
    this.draft = draft;
    this.review = undefined;
    this.error = "";
    this.update();
  }
  change(key: string, value: string) {
    if (!this.draft || this.review || this.busy) return;
    this.edit({
      ...this.draft,
      values: { ...this.draft.values, [key]: value },
    });
  }
  confirm() {
    return this.run(async () => {
      if (!this.draft) return;
      if (!this.review) {
        this.review = stockCommand(this.draft, this.options);
        return;
      }
      const cmd = this.review;
      this.draft = undefined;
      this.review = undefined;
      this.rows = undefined;
      try {
        await this.api.write(cmd);
      } finally {
        this.history = await this.api.local();
      }
    });
  }
  recover() {
    return this.run(async () => {
      if (!this.history.pending) return;
      await this.api.recover(this.history.pending.key);
      this.history = await this.api.local();
      this.options = await this.api.menu();
    });
  }
  get fields() {
    return this.draft ? stockFields(this.draft, this.options) : [];
  }
}
