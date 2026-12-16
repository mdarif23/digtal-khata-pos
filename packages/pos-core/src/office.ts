export const officeSections = {
  day: "Daily totals",
  expenses: "Expenses",
  finance: "Posted journal",
  commissions: "Commissions",
  loyalty: "Loyalty",
  warranties: "Warranties",
  orders: "Online orders",
  alerts: "Low stock",
};
export const officeActions = {
  expense: "Record unpaid expense",
  process: "Start processing",
  pack: "Record package",
  ready: "Mark ready to ship",
  dispatch: "Record dispatch",
};
export type OfficeSection = keyof typeof officeSections;
export type OfficeAction = keyof typeof officeActions;
export type OfficeMenu = {
  sections: OfficeSection[];
  currency: string;
  today: string;
  expense: boolean;
  categories: { id: number; name: string }[];
};
export type OfficeRow = {
  id: number;
  title: string;
  detail: string;
  tag?: string;
  actions?: OfficeAction[];
};
export type OfficePage = {
  rows: OfficeRow[];
  day?: string;
  metrics?: { label: string; value: number; unit: string }[];
};
type Period = "today" | "yesterday";
export type OfficeWrite =
  | {
      action: "expense";
      day: string;
      cents: number;
      title: string;
      category: number | null;
    }
  | {
      action: "process" | "pack" | "ready" | "dispatch";
      id: number;
      tag: string;
      packageType?: string;
      courier?: string;
      tracking?: string;
    };
export type OfficeReceipt = {
  action: OfficeAction | "cancelled";
  key: string;
  document?: number;
  status: string;
  cents?: number;
};
type Pending = { action: OfficeAction; key: string; expected: number };
export type OfficeHistory = { pending?: Pending; last?: OfficeReceipt };
export function officeJournal(
  read: () => OfficeHistory,
  save: (h: OfficeHistory) => void,
) {
  const invalid = () => Error("Check the previous expense or order.");
  function clear() {
    if (read().pending) throw invalid();
  }
  function start(cmd: OfficeWrite & { key: string }) {
    const { pending, last } = read();
    const expected = cmd.action === "expense" ? cmd.cents : cmd.id;
    if (
      pending ||
      !Object.hasOwn(officeActions, cmd.action) ||
      !cmd.key ||
      !Number.isSafeInteger(expected) ||
      expected <= 0
    )
      throw invalid();
    save({
      ...(last && { last }),
      pending: { key: cmd.key, action: cmd.action, expected },
    });
  }
  function resolve(r: OfficeReceipt, recover: boolean) {
    const p = read().pending;
    if (!p || !r || r.key !== p.key || !r.status) throw invalid();
    if (r.action === "cancelled") {
      if (!recover) throw invalid();
    } else if (
      p.action !== r.action ||
      !Number.isSafeInteger(r.document) ||
      r.document! <= 0 ||
      p.expected !== (r.action === "expense" ? r.cents : r.document)
    )
      throw invalid();
    save({ last: r });
  }
  function reject(key: string) {
    const { pending, last } = read();
    if (!pending || pending.key !== key) throw invalid();
    save(last ? { last } : {});
  }
  return { read, start, resolve, reject, clear };
}
export type OfficeClient = {
  local: () => Promise<OfficeHistory>;
  menu: () => Promise<OfficeMenu>;
  list: (
    section: OfficeSection,
    query: string,
    after: number,
    period: Period,
  ) => Promise<OfficePage>;
  write: (cmd: OfficeWrite) => Promise<OfficeReceipt>;
  recover: (key: string) => Promise<OfficeReceipt>;
};
type Field = {
  key: string;
  label: string;
  options?: { id: string; name: string }[];
};
export class OfficePanel {
  busy = false;
  error = "";
  menu: OfficeMenu | undefined;
  section: OfficeSection | undefined;
  period: Period = "today";
  query = "";
  page: OfficePage | undefined;
  history: OfficeHistory = {};
  draft: { action: OfficeAction; row?: OfficeRow } | undefined;
  values: Record<string, string> = {};
  review: OfficeWrite | undefined;
  private api: OfficeClient;
  private update: () => void;
  constructor(api: OfficeClient, update: () => void) {
    this.api = api;
    this.update = update;
  }
  private async run(work: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.update();
    try {
      await work();
    } catch (e) {
      this.error =
        e instanceof Error ? e.message : "Reconnect to your assigned server.";
    } finally {
      this.busy = false;
      this.update();
    }
  }
  open() {
    return this.run(async () => {
      this.history = await this.api.local();
      if (this.history.pending) return;
      this.menu = await this.api.menu();
      await this.load(this.menu.sections[0]);
    });
  }
  private async load(section: OfficeSection | undefined, after = 0) {
    this.page = undefined;
    if (this.section !== section) this.query = "";
    this.section = section;
    if (section)
      this.page = await this.api.list(
        section,
        this.query.trim(),
        after,
        this.period,
      );
  }
  select(s: OfficeSection, period: Period = this.period) {
    return this.run(async () => {
      this.period = period;
      await this.load(s);
    });
  }
  search(q: string) {
    this.query = q;
    this.page = undefined;
    this.update();
  }
  find(after = 0) {
    return this.run(() => this.load(this.section, after));
  }
  start(action?: OfficeAction, row?: OfficeRow) {
    this.draft = action ? { action, ...(row && { row }) } : undefined;
    this.values = {};
    this.review = undefined;
    this.error = "";
    this.update();
  }
  get fields(): Field[] {
    switch (this.draft?.action) {
      case "expense":
        return [
          { key: "title", label: "Expense title" },
          { key: "amount", label: "Amount" },
          {
            key: "category",
            label: "Category",
            options: [
              { id: "", name: "Uncategorized" },
              ...(this.menu?.categories ?? []).map((x) => ({
                id: String(x.id),
                name: x.name,
              })),
            ],
          },
        ];
      case "pack":
        return [{ key: "packageType", label: "Package type" }];
      case "dispatch":
        return [
          { key: "courier", label: "Courier" },
          { key: "tracking", label: "Tracking number" },
        ];
      default:
        return [];
    }
  }
  change(k: string, v: string) {
    if (!this.busy) {
      this.review = undefined;
      this.values[k] = v;
      this.error = "";
      this.update();
    }
  }
  edit() {
    this.review = undefined;
    this.update();
  }
  value(f: Field) {
    return (
      f.options?.find((x) => x.id === (this.values[f.key] ?? ""))?.name ??
      this.values[f.key] ??
      ""
    );
  }
  private command(): OfficeWrite {
    if (!this.draft || !this.menu) throw Error("Reload the page.");
    const { action, row } = this.draft;
    const field = (k: string) => {
      const s = this.values[k]?.trim();
      if (!s || s.length > 80)
        throw Error("Complete each field using up to 80 characters.");
      return s;
    };
    if (action === "expense") {
      const amount = field("amount"),
        cents = Math.round(Number(amount) * 100);
      if (!/^\d+(\.\d{1,2})?$/.test(amount) || cents < 1 || cents > 999999999)
        throw Error("Check the expense amount.");
      return {
        action,
        day: this.menu.today,
        cents,
        title: field("title"),
        category: this.values.category ? Number(this.values.category) : null,
      };
    }
    if (!row?.tag || !row.actions?.includes(action))
      throw Error("Refresh this order.");
    return {
      action,
      id: row.id,
      tag: row.tag,
      ...(action === "pack" && { packageType: field("packageType") }),
      ...(action === "dispatch" && {
        courier: field("courier"),
        tracking: field("tracking"),
      }),
    };
  }
  confirm() {
    return this.run(async () => {
      if (!this.review) {
        this.review = this.command();
        return;
      }
      const cmd = this.review;
      this.draft = undefined;
      this.review = undefined;
      this.page = undefined;
      try {
        await this.api.write(cmd);
      } finally {
        this.history = await this.api.local();
      }
      await this.load(this.section);
    });
  }
  recover() {
    return this.run(async () => {
      if (!this.history.pending) return;
      await this.api.recover(this.history.pending.key);
      this.history = await this.api.local();
      this.menu = await this.api.menu();
      await this.load(this.menu.sections[0]);
    });
  }
  get result() {
    const r = this.history.last;
    return r
      ? [
          r.status,
          r.document && "#" + r.document,
          r.cents && (r.cents / 100).toFixed(2),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  }
}
