import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trades } from "../src/platform/trade.ts";
import { cashScope } from "../src/platform/cash.ts";
import { tradeCommand, blankTrade, usedBasket } from "@ezpos/pos-core";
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
