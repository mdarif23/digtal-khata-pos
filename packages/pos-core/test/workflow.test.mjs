import test from "node:test";
import assert from "node:assert/strict";
import { checkoutDecision, confirmationState, createCheckout, offlineDemand } from "../dist/index.js";

const payload = { idempotencyKey: "original-key", payments: [{ method: "cash", amount: 100 }] };
const record = { version: 1, kind: "sale", scope: "A", destination: "shop", payload };
function setup() {
  const events = [];
  let stored;
  const services = {
    session: () => ({ scope: "A", destination: "shop" }),
    quote: { current: () => true },
    operations: {
      save: async r => { events.push("save"); stored = r; },
      load: async () => stored,
      finish: async (_, applied) => { events.push(applied ? "commit" : "discard"); stored = null; },
    },
    inventory: { reserveAndRecord: async () => { events.push("debit+save"); return "local"; } },
    transport: {
      errorStatus: error => error.status,
      submit: async p => {
        assert.equal(p, payload);
        events.push("submit");
        return { saleId: 18, invoiceNumber: "S18", receipt: "S18" };
      },
    },
    printing: { present: receipt => events.push("receipt " + receipt) },
    drawer: { open: sale => events.push("drawer " + sale) },
    status: state => events.push(state),
  };
  return { events, services, checkout: createCheckout(services) };
}

test("confirmation precedes drawer and final receipt", async () => {
  const { events, checkout } = setup();
  await checkout.submit(record);
  assert.deepEqual(events, ["save","pending","submit","commit","applied","drawer 18","receipt S18"]);
});

test("only positive cash opens the drawer once per confirmed split", async () => {
  for (const amount of [undefined, 0, -1, NaN, Infinity, 30]) {
    const { events, services, checkout } = setup();
    services.transport.submit = async () => ({ saleId: 18, invoiceNumber: "S18", receipt: "S18" });
    const payments = [{ method: "card", amount: 70 }, { method: "cash", amount }];
    await checkout.submit({ ...record, payload: { ...payload, payments } });
    assert.deepEqual(events.filter(event => event.startsWith("drawer")), amount === 30 ? ["drawer 18"] : []);
    assert.equal(events.at(-1), "receipt S18");
  }
});

test("cash drawer follows confirmed cash only, including split and due sales", async () => {
  const cash = { method: "cash", amount: 10 };
  const due = { method: "due", amount: 90 };
  for (const [payments, opens] of [
    ...["card", "bangla_qr", "due", "store_credit", "gift_card", "loyalty_points"]
      .map(method => [[{ method, amount: 100 }], false]),
    [[{ method: "card", amount: 10 }, due], false],
    [[{ method: "cash", amount: 0, tendered: 10 }, due], false],
    [[cash, due], true],
    [[cash, { method: "bangla_qr", amount: 90 }], true],
    [[cash, { method: "cash", amount: 90 }], true],
  ]) {
    const { events, services, checkout } = setup();
    services.transport.submit = async () => ({ saleId: 18, invoiceNumber: "S18" });
    await checkout.submit({ ...record, payload: { ...payload, payments } });
    assert.deepEqual(events, ["save", "pending", "commit", "applied", ...(opens ? ["drawer 18"] : [])],
      JSON.stringify(payments));
  }
});

test("a failed local commit and subsequent recovery never signal the drawer", async () => {
  const { events, services, checkout } = setup();
  const finish = services.operations.finish;
  services.operations.finish = async () => { throw new Error("storage unavailable"); };
  await assert.rejects(checkout.submit(record), /storage unavailable/);
  assert.deepEqual(events, ["save", "pending", "submit"]);
  services.operations.finish = finish;
  await checkout.submit(record, true);
  await assert.rejects(checkout.submit(record, true), /saved operation/);
  assert.deepEqual(events.slice(3), ["pending", "submit", "commit", "applied", "receipt S18"]);
});

test("confirmation after a register change cannot signal the new drawer", async () => {
  const { events, services, checkout } = setup();
  const transmit = services.transport.submit;
  services.transport.submit = async p => {
    services.session = () => ({ scope: "B", destination: "shop" });
    return transmit(p);
  };
  await checkout.submit(record);
  assert.deepEqual(events, ["save", "pending", "submit", "commit"]);
});

test("lost reply recovers the durable request without kicking the drawer", async () => {
  const { events, services, checkout } = setup();
  const transmit = services.transport.submit;
  services.transport.submit = async () => { throw new Error("lost"); };
  await assert.rejects(checkout.submit(record));
  assert.deepEqual(events, ["save","pending","unknown"]);
  services.transport.submit = transmit;
  services.quote.current = () => false;
  await checkout.submit({ ...record, payload: { ...payload, payments: [] } }, true);
  assert.deepEqual(events.slice(3), ["pending","submit","commit","applied","receipt S18"]);
});

test("stale quote, wrong destination, unknown version and missing storage never submit", async () => {
  const { events, services, checkout } = setup();
  await assert.rejects(checkout.submit({ ...record, destination: "cloud" }));
  await assert.rejects(checkout.submit({ ...record, version: 2 }));
  await assert.rejects(checkout.submit(record, true));
  services.quote.current = () => false;
  await assert.rejects(checkout.submit(record));
  services.quote.current = () => true;
  services.operations.save = async () => { throw new Error("quota"); };
  await assert.rejects(checkout.submit(record));
  assert.deepEqual(events, []);
});

test("an incomplete acknowledgement stays unknown, a definite refusal is rejected", async () => {
  const { services, checkout, events } = setup();
  services.transport.submit = async () => ({ saleId: 42, receipt: "invalid" });
  await assert.rejects(checkout.submit(record));
  services.transport.submit = async () => { throw { status: 422 }; };
  await assert.rejects(checkout.submit(record, true));
  assert.deepEqual(events, ["save","pending","unknown","pending","discard","rejected"]);
});

test("offline cash is pending until the server confirms it, including conflicts", async () => {
  const { events, checkout } = setup();
  assert.equal(await checkout.offline(payload), "local");
  assert.deepEqual(events, ["debit+save","pending"]);
  assert.equal(confirmationState({status:"synced",conflictId:8}), "applied-review");
  assert.equal(confirmationState({status:"pending",attempts:1}), "unknown");
  assert.deepEqual(offlineDemand([{variants:[{id:8}], quantity:2, conversionFactor:12}]), [{variantId:8,baseQty:24}]);
});

test("offline goods and quote approvals stop before payment", () => {
  const sale = { cart: [], data: payload, quote: {quoteCurrent:false}, offline:false };
  assert.equal(checkoutDecision(sale), "stale");
  const quote = {quoteCurrent:true,marginProtection:{reviewKey:"R",approvalRequired:true}};
  assert.equal(checkoutDecision({...sale,quote}), "permission");
  assert.equal(checkoutDecision({...sale,quote,canOverride:true}), "reason");
  assert.equal(checkoutDecision({...sale,quote,canOverride:true,reason:"offer"}), "approval");
  for (const trackingType of ["serial","batch"]) {
    assert.equal(checkoutDecision({...sale,offline:true,cart:[{trackingType}]}), "tracked");
  }
  assert.equal(checkoutDecision({...sale,offline:true,data:{payments:[{method:"due"}]}}), "offlineCash");
});
