import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trades } from "../src/platform/trade.ts";
import { cashScope } from "../src/platform/cash.ts";
import { tradeCommand, blankTrade, previewCommand, usedBasket, assignmentReady,
  startTender, editTender, reviewedTender, tenderState, pricingCommand } from "@ezpos/pos-core";
import { canApprove, exchangeContext, newTradeForm, quotedExchange, reviseSelection, settlement } from "../src/platform/reversal.ts";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "wave-b-")),
    path = join(dir, "register.db");
  let db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const sqlite = {
    execSync: (q) => db.exec(q),
    runSync: (q, ...args) => db.prepare(q).run(...args),
    getAllSync: (q, ...args) => db.prepare(q).all(...args),
  };
  return {
    client: (transport, scope = "A") =>
      trades(
        sqlite,
        scope,
        randomUUID,
        transport,
        (e) => e.message === "rejected",
        () => false,
      ),
    restart() {
      db.close();
      db = new DatabaseSync(path);
    },
    lock() {
      db.exec("PRAGMA query_only=ON");
    },
  };
}
const original = {
  invoice: "INV-34", saleId: 34, multiLine: true, canVoid: true,
  collectionMethods: ["cash", "card", "bangla_qr"],
  refundMethods: ["original_tenders", "store_credit", "original_payment", "cash"],
  lines: [{saleItemId: 17, quantity: 2, remaining: 2, canExchangePart: true,
    returnSerials: [{id: 7, code: "SN7"}, {id: 8, code: "SN8"}]}],
};
const order = {
  shiftId: 5, customerId: null, total: 25,
  items: [{variantId: 8, quantity: 1, uomConversionId: null}],
};
const tenderRights = {
  tenders: true, gift_card: true, split: true, due: true, store_credit: true, loyalty_points: true, pricingReview: true,
  redemption: { rate: 2, min: 1, max: 30 },
};
const draft = {...blankTrade, action: "tenders"};
const gift = {giftAmount: "৫", giftCode: "ABCD-EFGH-JKLM"};
const quote = {total: 26.25, vat: 1.25, usesTaxRules: false, review: "SIGNED_REVIEW", belowMinimum: true};

test("commission shares use exact basis points and require matching sale and line assignments on recovery", async t => {
  const f = fixture(t);
  const team = {required:true,people:[{userId:2,fullName:"Ada"},{userId:8,fullName:"Bela"}]};
  const staff = {primary:2,secondary:8,primaryPercent:"৬২.৫"};
  const commission = {shares:[{userId:2,shareBps:6250},{userId:8,shareBps:3750}]};
  const form = {...draft, staff};
  assert.equal(assignmentReady(undefined,1,team),false);
  assert.equal(assignmentReady({lines:[2]},1,team),true);
  assert.equal(assignmentReady({lines:[2,null]},2,team),false);
  assert.equal(assignmentReady({primary:3},1,team),false);
  assert.equal(assignmentReady({...staff,secondary:2},1,team),false);
  for(const primaryPercent of ["100","0","0.001","-4","1e1",""]) {
    assert.equal(assignmentReady({...staff,primaryPercent},1,team),false);
  }
  assert.deepEqual(pricingCommand(form,order).commission,commission);
  const selected = {...reviewedTender(form,quote),amount:"26.25"};
  assert.equal(editTender(selected,{staff:{lines:[2]}}).pricingReview,undefined);
  const cmd=tradeCommand(selected,order);
  assert.deepEqual(cmd.commission,commission);
  let key;
  await assert.rejects(f.client(async body=>{key=body.key; throw Error("lost");}).write(cmd),/lost/);
  f.restart();
  const receipt={action:"tenders",status:"completed",shiftId:5,total:26.25,cash:26.25,due:0,tenders:[],
    saleId:36,invoice:"INV-36",key};
  for(const bad of [undefined,{lines:[8]},{shares:[...commission.shares].reverse()}]){
    const retry=f.client(async body=>{
      assert.deepEqual(body,{action:"recover",key,tenders:true,commission:true});
      return {...receipt,commission:bad};
    });
    await assert.rejects(retry.recover(), /original transaction/);
    assert.deepEqual(retry.read().pending.commission,commission);
  }
  const recovered=f.client(async ()=>({...receipt,commission}));
  await recovered.recover();
  assert.deepEqual(recovered.read().last.commission,commission);
  assert.equal(recovered.read().pending,undefined);
  assert.deepEqual(tradeCommand({...blankTrade,action:"card",staff:{lines:[2]}},order).commission,{lines:[2]});
});

test("pricing preview is read-only and revising the VAT, batch or clearance invalidates a manager review", async t => {
  const f = fixture(t);
  const batch = {...order, vatPercent: 5, items: [{...order.items[0], batchId: 20, markdownId: 8}]};
  const form = startTender(draft, batch);
  assert.equal(form.markdownId, 8);
  assert.equal(form.vatPercent, "5");
  const cmd = pricingCommand({...form, ...gift, pricingPin: "198234", pricingReason: "Private"}, batch);
  assert.equal(cmd.markdownId, 8);
  assert.equal(cmd.vatPercent, 5);
  assert.equal(cmd.action, "previewPricing");
  for (const key of ["giftCode", "giftAmount", "key", "pricingPin", "pricingReason", "total"])
    assert.equal(key in cmd, false);
  let reply = quote;
  const client = f.client(async c => {
    assert.deepEqual(c, cmd);
    return reply;
  });
  assert.deepEqual(await client.pricing(cmd), quote);
  for (const invalid of [{...quote, total: -9}, {...quote, review: ""}, {...quote, vat: "1.25"}]) {
    reply = invalid;
    await assert.rejects(client.pricing(cmd), /prices/);
  }
  assert.deepEqual(client.read(), {});
  const reviewed = {...reviewedTender(form, quote), ...gift, amount: "২১.২৫",
    pricingReason: "Clearance", pricingPin: "১৯৮২৩৪", pricingManagerId: "৫৯"};
  assert.equal(tenderState(reviewed, batch, tenderRights, quote).ready, true);
  const result = tradeCommand(reviewed, batch);
  assert.equal(result.cash, 21.25);
  assert.equal(result.pricingManagerId, 59);
  assert.equal(result.pricingPin, "198234");
  assert.equal(result.total, 26.25);
  assert.equal(tenderState(reviewed, batch, {...tenderRights, split: false}, quote).ready, false);
  assert.equal(tenderState(reviewed, batch, {...tenderRights, gift_card: false}, quote).ready, false);
  for (const change of [{vatPercent: "7"}, {markdownId: 0}, {clearance: true}]) {
    const next = editTender(reviewed, change);
    assert.equal(next.pricingPin, "");
    for (const key of ["pricingReview", "approvedTotal", "giftAmount", "giftCode"])
      assert.equal(key in next, false);
    assert.equal(tenderState(next, batch, tenderRights, quote).ready, false);
  }
  const edited = editTender(reviewed, {giftCode: "ABCD-EFGH-JKMN"});
  assert.equal(edited.pricingPin, "");
  assert.equal(edited.pricingReview, quote.review);
  assert.equal(tenderState(edited, batch, tenderRights, quote).ready, false);
});

test("a manager-only quote blocks a second payment route until the current price is reviewed", () => {
  const start = startTender(draft, order, true);
  const amount = {...start, giftAmount: "25", giftCode: gift.giftCode};
  assert.equal(tenderState(amount, order, tenderRights).ready, false);
  const next = {...reviewedTender(start, quote), amount: "26.25"};
  assert.equal(tenderState(next, order, tenderRights, quote).ready, false);
  const approved = {...next, pricingPin: "1234", pricingReason: "Manager review"};
  assert.equal(tenderState(approved, order, tenderRights, {...quote, review: "new"}).ready, false);
  assert.equal(tenderState(approved, order, tenderRights, quote).ready, true);
  const cashOnly = tradeCommand(approved, order);
  assert.deepEqual(cashOnly.tenders, []);
  assert.equal(cashOnly.cash, 26.25);
});

test("a gift and three customer methods recover without cash or a second debit after restart", async t => {
  const f = fixture(t);
  const basket = {...order, customerId: 16};
  const form = {...reviewedTender(draft, quote), ...gift, creditAmount: "7.25", loyaltyAmount: "6", dueAmount: "8",
    pricingPin: "198234", pricingReason: "Private"};
  assert.equal(tenderState(form, basket, tenderRights, quote).ready, true);
  const cmd = tradeCommand(form, basket, undefined, tenderRights.redemption);
  assert.deepEqual(cmd.tenders, [
    {method: "gift_card", amount: 5, code: "ABCDEFGHJKLM"},
    {method: "store_credit", amount: 7.25}, {method: "loyalty_points", amount: 6, points: 3}, {method: "due", amount: 8},
  ]);
  assert.equal(cmd.cash, 0);
  let receipt, posted = 0;
  const client = f.client(async input => {
    posted++;
    receipt = {key: input.key, shiftId: 5, invoice: "INV-35", saleId: 35, status: "completed", action: "tenders",
      total: 26.25, cash: 0, tenders: input.tenders, due: 8};
    throw Error("offline");
  });
  await assert.rejects(client.write(cmd), /offline/);
  const secret = /ABCDEFGHJKLM|giftCode|198234|Private|SIGNED_REVIEW/;
  assert.doesNotMatch(JSON.stringify(client.read()), secret);
  f.restart();
  let reply = {...receipt, tenders: [{method: "store_credit", amount: 5}, ...receipt.tenders.slice(1)]};
  const offline = f.client(async input => {
    assert.deepEqual(input, {action: "recover", key: receipt.key, tenders: true});
    return reply;
  });
  await assert.rejects(offline.recover(), /original/);
  assert.ok(offline.read().pending);
  await assert.rejects(offline.pricing(pricingCommand(draft, basket)), /original/);
  reply = receipt;
  assert.equal(usedBasket(await offline.recover()), true);
  assert.equal(offline.read().pending, undefined);
  assert.doesNotMatch(JSON.stringify(offline.read()), secret);
  assert.equal(offline.read().last.due, 8);
  assert.equal(posted, 1);
});

const selection = {
  ...newTradeForm("exchange", original), line: 17, quantity: "1", partial: true, serialIds: [8],
};
const delta = {returnTotal: 20, replacementTotal: 25, difference: 5};

test("exchange preview validates totals, sends selected loose serials and leaves no pending action", async t => {
  const f = fixture(t);
  const command = previewCommand({...selection, pin: "142857", reason: "Private",
    collectionMethod: "card", reference: "EXT34", externalConfirmed: true}, order, original);
  assert.equal(command.action, "previewExchange");
  assert.deepEqual(command.partial, [{saleItemId: 17, quantity: 1, serialIds: [8]}]);
  for (const field of ["key", "pin", "reason", "collectionMethod", "reference", "externalConfirmed", "difference"])
    assert.equal(field in command, false);
  let reply = delta;
  const client = f.client(async request => {
    assert.deepEqual(request, command);
    return reply;
  });
  assert.deepEqual(await client.preview(command, 25), delta);
  for (const invalid of [null, {...delta, difference: -5}, {...delta, returnTotal: 19},
    {...delta, difference: 6, replacementTotal: 26}]) {
    reply = invalid;
    await assert.rejects(client.preview(command, 25), /replacement basket/);
  }
  assert.deepEqual(client.read(), {});
  assert.throws(() => previewCommand({...selection, serialIds: [9]}, order, original));
});

test("a revised selection invalidates the preview, PIN and external payment confirmation", () => {
  const form = {...quotedExchange(selection, original, delta), collectionMethod: "card",
    pin: "142857", reference: "EXT34", externalConfirmed: true};
  assert.ok(canApprove(form, original, delta));
  assert.equal(canApprove({...form, externalConfirmed: false}, original, delta), false);
  assert.equal(canApprove({...form, reference: "X\nY"}, original, delta), false);
  assert.equal(canApprove(form, {...original, collectionMethods: ["cash"]}, delta), false);
  for (const change of [{serialIds: [7]}, {category: "damaged"}, {disposition: "inspection"}]) {
    const revised = reviseSelection(form, change);
    assert.equal(canApprove(revised, original, delta), false);
    assert.equal(revised.pin, "");
    for (const field of ["externalConfirmed", "reference", "collectionMethod"]) assert.equal(field in revised, false);
    if (change.category === "damaged") assert.equal(revised.disposition, "damaged");
  }
  for (const patch of [{items: [{...order.items[0], variantId: 18}]}, {shiftId: 2}, {customerId: 6}])
    assert.notEqual(exchangeContext(order, original), exchangeContext({...order, ...patch}, original));
  assert.deepEqual(newTradeForm("exchange"), {...blankTrade, action: "exchange"});
});

test("review-only invoices and unsupported refund routes cannot be approved", () => {
  const form = {...newTradeForm("return", original), line: 17};
  assert.equal(form.refundMethod, "original_tenders");
  for (const review of ["delivery", "allocation", "tender"])
    assert.equal(canApprove(form, {...original, review}), false);
  assert.equal(canApprove(newTradeForm("void"), {...original, canVoid: false}), false);
  const surplus = {returnTotal: 30, replacementTotal: 25, difference: -5};
  assert.deepEqual(settlement(original, "exchange", surplus).refunds, ["original_payment", "cash"]);
  const restricted = {...original, refundMethods: ["store_credit"]};
  assert.equal(canApprove(quotedExchange(selection, restricted, surplus), restricted, surplus), false);
  const even = {returnTotal: 25, replacementTotal: 25, difference: 0};
  assert.ok(canApprove(quotedExchange(selection, original, even), original, even));
});

test("external exchange recovery keeps the reference private and refuses a different payment", async t => {
  const f = fixture(t);
  const form = {...quotedExchange(selection, original, delta), pin: "142857", reason: "Wrong size",
    collectionMethod: "bangla_qr", reference: "EXT34", externalConfirmed: true};
  const cmd = tradeCommand(form, order, original);
  const first = f.client(async request => {
    assert.equal(request.reference, "EXT34");
    assert.equal(request.externalConfirmed, true);
    throw Error("reply lost");
  });
  await assert.rejects(first.write(cmd), /reply lost/);
  const {key} = first.read().pending;
  f.restart();
  const receipt = {key, action: "exchange", status: "completed", shiftId: 5, saleId: 34,
    invoice: "INV-34", refundId: 11, replacementId: 35, replacement: "INV-35",
    difference: 5, collectionMethod: "bangla_qr", externalIn: 5, cashIn: 0};
  const retry = f.client(async request => {
    assert.deepEqual(request, {action: "recover", key});
    return receipt;
  });
  assert.doesNotMatch(JSON.stringify(retry.read()), /142857|Wrong size|EXT34|serialIds/);
  await assert.rejects(retry.preview(previewCommand(selection, order, original), 25));
  for (const wrong of [{collectionMethod: "cash"}, {externalIn: 4}, {cashIn: 5}])
    await assert.rejects(f.client(async () => ({...receipt, ...wrong})).recover());
  assert.ok(retry.read().pending);
  assert.deepEqual(await retry.recover(), receipt);
  assert.deepEqual(retry.read(), {last: receipt});
});

test("store credit returns reconcile after restart without recording a cash payout", async t => {
  const f = fixture(t);
  const form = {...newTradeForm("return", original), line: 17, serialIds: [7], quantity: "1",
    category: "quality_issue", disposition: "inspection", refundMethod: "store_credit",
    pin: "142857", reason: "Defective clasp"};
  const cmd = tradeCommand(form, {...order, items: [], total: 0}, original);
  const client = f.client(async request => {
    assert.equal(request.disposition, "inspection");
    assert.equal(request.refundMethod, "store_credit");
    assert.deepEqual(request.serialIds, [7]);
    throw Error("lost");
  });
  await assert.rejects(client.write(cmd), /lost/);
  f.restart();
  const receipt = {action: "return", shiftId: 5, saleId: 34, invoice: "INV-34", status: "completed",
    refundId: 11, refundTotal: 20, storeCredit: 20, cashOut: 0, receivableReduction: 0, electronic: 0};
  await assert.rejects(f.client(async ({key}) => ({key, ...receipt, cashOut: 20})).recover());
  await assert.rejects(f.client(async ({key}) => ({key, ...receipt, storeCredit: 0, cashOut: 20})).recover());
  const retry = f.client(async ({key}) => ({key, ...receipt}));
  assert.equal((await retry.recover()).storeCredit, 20);
  assert.equal(retry.read().pending, undefined);
});

test("a two-line exchange survives restart only for the original register and cashier", async t=>{
  const f=fixture(t);
  const identity={platform:"android",installationId:"device",destination:"shop",businessId:1,
    locationId:2,terminalId:3,userId:4};
  const scope=cashScope("https://lab.test",identity);
  const others=[
    cashScope("https://other.test",identity),
    ...Object.keys(identity).filter(k=>k!=="platform").map(k=>
      cashScope("https://lab.test",{...identity,[k]:typeof identity[k]==="number"?99:"other"})),
  ];
  const cmd=tradeCommand({...blankTrade,action:"exchange",pin:"142857",reason:"New size",
    savedLines:[{line:1,quantity:"1"}],line:2,amount:"5"},
    {items:[{variantId:8,quantity:2.5,uomConversionId:null}],customerId:null,total:25,shiftId:5},
    {multiLine:true,invoice:"INV-1",saleId:1,lines:[1,2].map(saleItemId=>({saleItemId,quantity:1,remaining:1}))});
  let key;
  const first=f.client(async request=>{
    assert.deepEqual(request.additional,[2]);
    key=request.key;
    throw Error("Lost response");
  },scope);
  await assert.rejects(first.write(cmd),/Lost response/);
  f.restart();
  const checkOthers=()=>{
    for(const other of others) assert.deepEqual(f.client(()=>assert.fail(),other).read(),{});
  };
  checkOthers();
  const receipt={action:"exchange",key,shiftId:5,status:"completed",invoice:"INV-1",
    saleId:1,refundId:2,replacementId:3,replacement:"INV-2",difference:5};
  const retry=f.client(async request=>{
    assert.deepEqual(request,{action:"recover",key});
    return receipt;
  },scope);
  assert.doesNotMatch(JSON.stringify(retry.read()),/142857|New size|replacements|additional/);
  await assert.rejects(retry.write(cmd));
  assert.deepEqual(await retry.recover(),receipt);
  f.restart();
  checkOthers();
  assert.deepEqual(f.client(()=>assert.fail(),scope).read(),{last:receipt});
});

test("partial exchange recovers a cash payout after restart without a second write", async t=>{
  const f=fixture(t);
  const cmd=tradeCommand({...blankTrade,action:"exchange",pin:"142857",reason:"Fewer units",
    line:9,partial:true,quantity:"0.75",amount:"−২.৫০"},
    {items:[{variantId:8,quantity:1,uomConversionId:null}],customerId:null,total:5,shiftId:5},
    {multiLine:true,invoice:"INV-4",saleId:4,lines:[
      {saleItemId:9,quantity:2,remaining:1,canExchangePart:true,weighted:true},
    ]});
  let key, writes=0;
  const first=f.client(async request=>{
    writes++;
    key=request.key;
    assert.deepEqual(request.partial,[{saleItemId:9,quantity:0.75}]);
    assert.equal(request.difference,-2.5);
    throw Error("Lost reply");
  });
  await assert.rejects(first.write(cmd),/Lost reply/);
  f.restart();
  const receipt={action:"exchange",key,shiftId:5,status:"completed",invoice:"INV-4",
    saleId:4,refundId:8,replacementId:10,replacement:"INV-5",difference:-2.5};
  const wrong=f.client(async ()=>({...receipt,difference:2.5}));
  await assert.rejects(wrong.recover());
  assert.doesNotMatch(JSON.stringify(wrong.read()),/142857|Fewer units|partial|replacements/);
  await assert.rejects(first.write(cmd));
  const retry=f.client(async request=>{
    assert.deepEqual(request,{action:"recover",key});
    return receipt;
  });
  assert.deepEqual(await retry.recover(),receipt);
  assert.equal(writes,1);
  assert.deepEqual(retry.read(),{last:receipt});
});

const base = {
  action: "card",
  shiftId: 5,
  customerId: 7007,
  items: [{ variantId: 1, quantity: 1, uomConversionId: null }],
  cash: 20,
  total: 100,
};
for (const action of ["store_credit","loyalty_points"]) for (const tracked of [false,true]) {
  test(action+(tracked?" with tracked stock":"")+" keeps the original receipt after a lost response and rejects changed amounts", async t=>{
    const f=fixture(t);
    const items=tracked ? [
      {...base.items[0],batchId:347},
      {...base.items[0],variantId:2,serialNumbers:["TRACK-27"]},
    ] : base.items;
    const basket={shiftId:5,customerId:7007,items,total:100};
    const program={rate:2,min:5,max:50};
    const form={...blankTrade,action,amount:"20"};
    assert.throws(()=>tradeCommand(form,{...basket,customerId:null},undefined,program));
    if (action==="loyalty_points") {
      assert.throws(()=>tradeCommand({...form,amount:"98"},basket,undefined,program));
      assert.throws(()=>tradeCommand(form,basket,undefined,{...program,max:39}));
    }
    const payload=tradeCommand(form,basket,undefined,program);
    let receipt;
    const first=f.client(async cmd=>{
      assert.equal(cmd.cash,20);
      assert.deepEqual(cmd.items,items);
      if(action==="loyalty_points") assert.equal(cmd.points,40);
      receipt={key:cmd.key,action,shiftId:5,total:100,cash:20,redeemed:80,due:0,
        ...(action==="loyalty_points" && {points:40}),saleId:8,invoice:"INV8",status:"completed"};
      throw Error("lost");
    });
    await assert.rejects(first.write(payload),/lost/);
    assert.doesNotMatch(JSON.stringify(first.read()),/7007|variantId|batchId|serialNumbers|TRACK-27/);
    f.restart();
    await assert.rejects(f.client(async()=>({...receipt,redeemed:79})).recover());
    if(action==="loyalty_points") await assert.rejects(f.client(async()=>({...receipt,points:39})).recover());
    const again=f.client(async cmd=>{
      assert.deepEqual(cmd,{action:"recover",key:receipt.key});
      return receipt;
    });
    assert.equal(usedBasket(await again.recover()),true);
    assert.deepEqual(again.read(),{last:receipt});
  });
}

for (const method of ["untracked","card","bangla_qr","delivery-card","delivery-qr","override-card","override-qr"]) test(method+" restores a verified split by key after a restart", async (t) => {
  const action=method.endsWith("qr")?"bangla_qr":"card";
  const items=method==="untracked"?base.items:[{...base.items[0],batchId:42},{...base.items[0],variantId:2,serialNumbers:["LAB28"]}];
  if(method.startsWith("override-")) items[1].priceOverride={unitPrice:55,reason:"Price match"};
  const extras=method.startsWith("delivery-") ? {
    delivery:{name:"Buyer29",phone:"01700000000",zoneId:19,quotedFee:10,address:"Lab lane"},
    charges:[{label:"Wrap29",amount:5}],
  } : {};
  const payload={...base,action,items,...extras};
  const f = fixture(t);
  let key;
  const client = f.client(async (cmd) => {
    assert.deepEqual(cmd.items, items);
    assert.deepEqual(cmd.delivery,extras.delivery);
    assert.deepEqual(cmd.charges,extras.charges);
    key = cmd.key;
    return {
      action,
      key,
      shiftId: 5,
      total: 100,
      cash: 20,
      providerAmount: 80,
      status: "pending",
      transactionId: "provider",
      code: "private-link",
    };
  });
  const reply = await client.write(payload);
  assert.equal(reply.status, "pending");
  assert.doesNotMatch(
    JSON.stringify(client.read()),
    /private-link|7007|variantId|batchId|serialNumbers|LAB28|Buyer29|01700000000|Lab lane|Wrap29/,
  );
  f.restart();
  const other = f.client(() => assert.fail(), "other");
  assert.deepEqual(other.read(), {});
  const again = f.client(async (cmd) => {
    assert.deepEqual(cmd, { action: "recover", key });
    return { ...reply, status: "completed", invoice: "INV-1", saleId: 22 };
  });
  await assert.rejects(again.write(payload));
  assert.equal((await again.recover()).invoice, "INV-1");
  assert.equal(again.read().pending, undefined);
  assert.equal(again.read().last.code, undefined);
});
test("a wrong reference, incorrect split or unverified amount cannot clear the pending key", async (t) => {
  const f = fixture(t);
  let sent;
  const c = f.client(async (cmd) => {
    sent = cmd;
    throw Error("lost");
  });
  await assert.rejects(c.write(base));
  for (const wrong of [
    { key: randomUUID() },
    { providerAmount: 100 },
    { cash: 30 },
    { shiftId: 6 },
    { status: "accepted" },
  ]) {
    const again = f.client(async () => ({
      ...sent,
      transactionId: "verified",
      invoice: "S-1",
      status: "completed",
      providerAmount: 80,
      saleId: 1,
      ...wrong,
    }));
    await assert.rejects(again.recover());
    assert.ok(again.read().pending);
  }
});
test("only the original provider refund is checked and PIN and reason stay out of storage", async (t) => {
  const f = fixture(t);
  const cmd = {
    action: "return",
    pin: "481290",
    reason: "secret note",
    saleId: 4,
    invoice: "B-1",
    saleItemId: 9,
    shiftId: 3,
    quantity: 1,
  };
  const first = f.client(async () => {
    throw Error("lost");
  });
  await assert.rejects(first.write(cmd));
  assert.doesNotMatch(JSON.stringify(first.read()), /481290|secret note/);
  f.restart();
  let status = "review";
  const next = f.client(async ({ key, action }) => {
    assert.equal(action, "recover");
    return {
      key,
      action: "return",
      shiftId: 3,
      saleId: 4,
      invoice: "B-1",
      refundId: 12,
      status,
      refundTotal: 50,
      electronic: 30,
      cashOut: 10,
      receivableReduction: 10,
    };
  });
  await next.recover();
  assert.ok(next.read().pending);
  status = "completed";
  await next.recover();
  assert.equal(next.read().last.refundId, 12);
});
test("read-only storage prevents sending, rejected request allows correction", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const client = f.client(() => {
    calls++;
    throw Error("rejected");
  });
  await assert.rejects(client.write(base));
  assert.deepEqual(client.read(), {});
  f.lock();
  await assert.rejects(client.write(base));
  assert.equal(calls, 1);
});
