import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { z } from "zod";

const key = z.string().trim().min(8).max(128);
export const sale = z.object({
  idempotencyKey:key, items:z.array(z.object({variantId:z.number().int().positive(),
    quantity:z.number().positive()}).loose()).min(1).max(1000),
  payments:z.tuple([z.object({method:z.literal("cash")}).loose()]),
}).loose();
export const checkout = z.object({
  scope:z.string().max(180), destination:z.literal("ezpos://register/api"),
  kind:z.literal("sale"), version:z.literal(1), payload:sale,
}).strict();
type Checkout = z.infer<typeof checkout>;
const feeLines=z.array(z.object({label:z.string().trim(),amount:z.number().nonnegative()}));
const receipt = z.object({saleId:z.number().int().positive(),invoiceNumber:z.string().trim().min(1),
  items:z.array(z.unknown()),finalTotal:z.number().finite()}).loose();

function encode(input:unknown) {
  const data = JSON.stringify(input, (field,value) => {
    if (/password|token|credential|authorization|installationkey|secret|cookie/i.test(field) && value != null)
      throw new Error("Credentials are not checkout records.");
    return value;
  });
  if (!data || data.length > 24_000_000) throw new Error("Invalid local record.");
  return data;
}
export type Grant = {id:string; variantId:number; units:number; expiresAt:number};
type Debit = {id:string; units:number};

// Only the Electron main process holds a writable connection. A completed
// SQLite commit is the boundary before sending, presenting or printing.
export class Journal {
  private db: DatabaseSync;
  static openProfile(folder:string) {
    const file=join(folder,"register.sqlite");
    const vault=existsSync(join(folder,"device.bin"));
    const size=statSync(file,{throwIfNoEntry:false})?.size;
    // SQLite would create a new database and could discard the remaining WAL.
    if (!size && (vault || ["-wal","-shm","-journal"].some(s=>existsSync(file+s))))
      throw Error("Recover the original register database before opening this profile.");
    const journal=new Journal(file,vault);
    if (!vault && journal.hasHistory()) {
      journal.close();
      throw Error("Recover the original installation before pairing.");
    }
    return journal;
  }
  hasOffline(scope?:string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='android_slots'").get()) return false;
    return !!(scope ? this.db.prepare("SELECT 1 FROM android_slots WHERE scope=? AND state!='released' LIMIT 1").get(scope)
      : this.db.prepare("SELECT 1 FROM android_slots LIMIT 1").get());
  }
  // Only project state counts for this cashier. No customer, payment, or
  // ticket payload leaves SQLite when the toolbar refreshes.
  recovery(scope:string) {
    const hasSale=!!this.pending(scope);
    const status={
      sale:hasSale, foreignSale:!hasSale&&Number(this.summary().pending)>0,
      register:!!this.read(scope,"register-history")?.pending,
      trade:!!this.read(scope,"trade-history")?.pending,
      stock:!!this.read(scope,"stock-history")?.pending,
      office:!!this.read(scope,"office-history")?.pending,
      reserved:0, offline:0,
    };
    if(this.hasOffline(scope)){
      const rows=this.db.prepare(
        "SELECT state,COUNT(*) AS n FROM android_slots WHERE scope=? AND state NOT IN ('confirmed','released') GROUP BY state"
      ).all(scope);
      for(const row of rows) {
        if(row.state==="ready") status.reserved+=Number(row.n);
        else status.offline+=Number(row.n);
      }
    }
    return status;
  }
  // Older renderers could checkpoint the rejected key again on a cart edit.
  // Only a durable rejection for this cashier proves the key can be retired.
  private draftKey(scope:string,id:string|null){
    if (typeof id !== "string") return id;
    const rejected=this.db.prepare("SELECT 1 FROM operations WHERE scope=? AND id=? AND state='rejected'").get(scope,id);
    return rejected ? null : id;
  }
  readDraft(scope:string){
    const draft=this.read(scope,"cart");
    if (draft) draft.checkoutIdempotencyKey=this.draftKey(scope,draft.checkoutIdempotencyKey);
    return draft;
  }
  saveDraft(scope:string,cart:unknown[],checkoutIdempotencyKey:string|null){
    // A later renderer notification cannot replace a frozen payment basket.
    if(this.pending(scope)||this.read(scope,"trade-history")?.pending)return;
    this.cache(scope,"cart",{cart,checkoutIdempotencyKey:this.draftKey(scope,checkoutIdempotencyKey)});
  }
  offlineStorage() {
    return {
      execSync:(sql:string)=>this.db.exec(sql),
      runSync:(sql:string,...args:(number|string)[])=>this.db.prepare(sql).run(...args),
      getAllSync:<T>(sql:string,...args:string[])=>this.db.prepare(sql).all(...args) as T[],
    };
  }
  private hasHistory() {
    if(this.hasOffline())return true;
    return !!this.db.prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM operations)
      OR EXISTS(SELECT 1 FROM receipts) OR EXISTS(SELECT 1 FROM grants)
      OR EXISTS(SELECT 1 FROM cache)`).get();
  }
  constructor(file:string,requireExisting=false) {
    const db = this.db = new DatabaseSync(file);
    try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version > 1) throw Error("A newer version is required to open this register.");
    if (version !== 1 && (version !== 0 || requireExisting || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()))
      throw Error("Local register requires recovery.");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;");
    if (version === 0) this.atomic(() => db.exec(`
      CREATE TABLE cache(scope TEXT,name TEXT,revision TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(scope,name)) STRICT;
      CREATE TABLE grants(scope TEXT,id TEXT,variant INTEGER,remaining INTEGER CHECK(remaining>=0),expires INTEGER,PRIMARY KEY(scope,id)) STRICT;
      CREATE TABLE operations(scope TEXT,id TEXT,state TEXT CHECK(state IN ('pending','sent','applied','rejected')),
        record TEXT NOT NULL,cart TEXT NOT NULL,created INTEGER,PRIMARY KEY(scope,id)) STRICT;
      CREATE UNIQUE INDEX single_payment ON operations(scope) WHERE state IN ('pending','sent');
      CREATE TABLE receipts(scope TEXT,id TEXT,sale INTEGER NOT NULL,body TEXT NOT NULL,drawer TEXT,
        PRIMARY KEY(scope,id), UNIQUE(scope,sale), FOREIGN KEY(scope,id) REFERENCES operations(scope,id)) STRICT;
      PRAGMA user_version=1;
    `));
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("Local register requires recovery.");
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close() { this.db.close(); }
  private atomic<T>(work:()=>T) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result=work(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  saveTrade(scope:string,value:unknown,clearCart:boolean){
    this.atomic(()=>{
      this.cache(scope,"trade-history",value);
      if(clearCart)this.cache(scope,"cart",{cart:[],checkoutIdempotencyKey:null});
    });
  }
  cache(scope:string,name:string,value:unknown) {
    const data=encode(value);
    const revision=createHash("sha256").update(data).digest("hex");
    this.db.prepare("INSERT OR REPLACE INTO cache VALUES(?,?,?,?)").run(scope,name,revision,data);
  }
  read(scope:string,name:string) {
    const row=this.db.prepare("SELECT body FROM cache WHERE scope=? AND name=?").get(scope,name);
    return row ? JSON.parse(String(row.body)) : null;
  }
  pending(scope:string) {
    const row=this.db.prepare("SELECT record FROM operations WHERE scope=? AND state IN ('pending','sent')").get(scope);
    return row ? JSON.parse(String(row.record)) as Checkout : null;
  }
  // No grant minting or disconnected sale capability is exposed to IPC.
  // A re-downloaded grant can never reset a consumed balance.
  grant(scope:string,g:Grant) {
    if (!Number.isSafeInteger(g.units) || g.units<=0 || !Number.isSafeInteger(g.variantId)) throw Error("Invalid grant.");
    this.db.prepare("INSERT INTO grants VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
      .run(scope,g.id,g.variantId,g.units,g.expiresAt);
  }
  remaining(scope:string,id:string) {
    return this.db.prepare("SELECT remaining FROM grants WHERE scope=? AND id=?").get(scope,id)?.remaining;
  }
  freeze(scope:string,input:unknown,cart:unknown[],debits:Debit[] = [],shift?:number) {
    const record=checkout.parse(input);
    this.atomic(()=>{
      if (this.summary().pending) throw Error("Reconcile the existing payment at its original register.");
      if (shift!==undefined) this.cache(scope,"shift",shift);
      const body=encode(record);
      this.db.prepare("INSERT INTO operations VALUES(?,?,'pending',?,?,?)")
        .run(scope,record.payload.idempotencyKey,body,encode(cart),Date.now());
      if (debits.length) {
        const demand=new Map<number,number>();
        for (const line of record.payload.items) {
          if (!Number.isSafeInteger(line.quantity)) throw Error("Whole units required.");
          demand.set(line.variantId,(demand.get(line.variantId)??0)+line.quantity);
        }
        for (const debit of debits) {
          if (!Number.isSafeInteger(debit.units)||debit.units<=0) throw Error("Invalid debit.");
          const row=this.db.prepare(`UPDATE grants SET remaining=remaining-? WHERE scope=? AND id=?
            AND remaining>=? AND expires>? RETURNING variant`).get(debit.units,scope,debit.id,debit.units,Date.now());
          if (!row) throw Error("Allowance unavailable.");
          const variant=Number(row.variant);
          demand.set(variant,(demand.get(variant)??0)-debit.units);
        }
        if ([...demand.values()].some(n=>n!==0)) throw Error("Unbalanced allowance.");
      }
      this.cache(scope,"cart",{cart,checkoutIdempotencyKey:record.payload.idempotencyKey});
    });
  }
  verifyFinish(scope:string,id:string,applied:boolean) {
    const row=this.db.prepare("SELECT state FROM operations WHERE scope=? AND id=?").get(scope,id);
    if(row?.state!==(applied?"applied":"rejected")) throw Error("Check the original receipt.");
  }
  sending(scope:string,payload:unknown) {
    const original=this.pending(scope);
    if (!original || !isDeepStrictEqual(original.payload,payload)) throw Error("Verify the original frozen checkout.");
    const changed=this.db.prepare("UPDATE operations SET state='sent' WHERE scope=? AND id=? AND state='pending'")
      .run(scope,original.payload.idempotencyKey);
    return { first: changed.changes===1, payload:original.payload };
  }
  reject(scope:string,id:string) {
    this.atomic(()=>{
      const row=this.db.prepare("UPDATE operations SET state='rejected',record=json_remove(record,'$.payload.delivery') WHERE scope=? AND id=? AND state='sent' RETURNING cart").get(scope,id);
      if (!row) throw Error("Verify this payment.");
      this.cache(scope,"cart",{cart:JSON.parse(String(row.cart)),checkoutIdempotencyKey:null});
    });
  }
  confirm(scope:string,id:string,response:unknown) {
    const result=z.object({sale:z.object({id:z.number(),invoiceNumber:z.string()}),receipt}).parse(response);
    if (result.sale.id!==result.receipt.saleId || result.sale.invoiceNumber!==result.receipt.invoiceNumber)
      throw Error("Invoice does not match this sale.");
    this.atomic(()=>{
      const pending=this.pending(scope)?.payload;
      if(pending?.delivery || (Array.isArray(pending?.charges) && pending.charges.length)){
        const fee=pending.delivery ? z.object({quotedFee:z.number().nonnegative()}).parse(pending.delivery).quotedFee : undefined;
        if(fee!==result.receipt.deliveryFee ||
           (pending.reviewedTotal!=null && pending.reviewedTotal!==result.receipt.finalTotal) ||
           !isDeepStrictEqual(feeLines.parse(pending.charges??[]),feeLines.parse(result.receipt.charges??[])))
          throw Error("Verify the original delivery fee and charges.");
      }
      // Only unresolved requests need the recipient and address for replay.
      const row=this.db.prepare("UPDATE operations SET state='applied',record=json_remove(record,'$.payload.delivery') WHERE scope=? AND id=? AND state='sent'").run(scope,id);
      if (row.changes!==1) throw Error("Verify this payment.");
      this.db.prepare("INSERT INTO receipts VALUES(?,?,?,?,NULL)").run(scope,id,result.sale.id,encode(result.receipt));
      this.cache(scope,"cart",{cart:[],checkoutIdempotencyKey:null});
    });
  }
  saved(scope:string,saleId:number) {
    const row=this.db.prepare("SELECT body FROM receipts WHERE scope=? AND sale=?").get(scope,saleId);
    if (!row) throw Error("Receipt not found.");
    return JSON.parse(String(row.body));
  }
  latest(scope:string) {
    return this.db.prepare("SELECT sale,drawer FROM receipts WHERE scope=? ORDER BY rowid DESC LIMIT 10").all(scope);
  }
  // Persist intent BEFORE dispatch. A timeout or restart cannot pulse twice.
  claimDrawer(scope:string,saleId:number,requestId:string) {
    const row=this.db.prepare("UPDATE receipts SET drawer=? WHERE scope=? AND sale=? AND drawer IS NULL")
      .run(requestId,scope,saleId);
    if (row.changes!==1) throw Error("Inspect the drawer and original command. Do not retry.");
  }
  // Setup is shown before a cashier is known. Include every profile scope
  // without changing the operation-only counters used for payment locks.
  setupSummary() {
    const operations=this.summary();
    const counters={ pending:Number(operations.pending), confirmed:Number(operations.confirmed), reserved:0 };
    if (!this.hasOffline()) return counters;
    const rows=this.db.prepare("SELECT state,COUNT(*) AS n FROM android_slots GROUP BY state").all();
    for (const row of rows) {
      const count=Number(row.n);
      if (row.state==="ready") counters.reserved+=count;
      else if (row.state==="confirmed") counters.confirmed+=count;
      else if (row.state!=="released") counters.pending+=count;
    }
    return counters;
  }
  summary() {
    return this.db.prepare(`SELECT count(*) AS recorded,
      count(*) FILTER(WHERE state IN ('pending','sent')) AS pending,
      count(*) FILTER(WHERE state='applied') AS confirmed FROM operations`).get()!;
  }
}
