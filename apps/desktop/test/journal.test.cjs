const {test}=require("node:test");
const assert=require("node:assert/strict");
const {spawnSync}=require("node:child_process");
const {backup,DatabaseSync}=require("node:sqlite");
const {existsSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync}=require("node:fs");
const {tmpdir}=require("node:os");
const {join}=require("node:path");
const {Journal}=require("../build/journal.cjs");
const order={kind:"sale",version:1,scope:"cart:1",destination:"ezpos://register/api",
  payload:{idempotencyKey:"sale-0001",items:[{variantId:1,quantity:2}],payments:[{method:"cash",amount:50}]}};
const reply={sale:{id:1,invoiceNumber:"R-1"},receipt:{saleId:1,invoiceNumber:"R-1",finalTotal:50,items:[]}};
function profile(t) {
  const dir=mkdtempSync(join(tmpdir(),"ezpos-pairing-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test("scoped recovery exposes only counters and protects the frozen cart",t=>{
  const journal=new Journal(join(profile(t),"register.sqlite"));
  try {
  const cart=[{id:3,quantity:2}];
  journal.saveDraft("a",cart,null);
  const storage=journal.offlineStorage();
  storage.execSync("PRAGMA query_only=ON");
  assert.throws(()=>journal.saveDraft("a",[],null));
  storage.execSync("PRAGMA query_only=OFF");
  assert.deepEqual(journal.read("a","cart"),{cart,checkoutIdempotencyKey:null});
  journal.cache("a","trade-history",{pending:{key:"sensitive"}});
  journal.saveDraft("a",[],null);
  assert.deepEqual(journal.read("a","cart").cart,cart);
  assert.equal(journal.recovery("a").trade,true);
  journal.saveTrade("a",{},false);
  journal.freeze("a",order,cart);
  journal.saveDraft("a",[],null);
  assert.deepEqual(journal.read("a","cart").cart,cart);
  journal.cache("a","register-history",{pending:{key:"sensitive"}});
  journal.cache("b","stock-history",{pending:{key:"other"}});
  storage.execSync(`CREATE TABLE android_slots(scope TEXT,state TEXT);
    INSERT INTO android_slots VALUES ('a','ready'),('a','confirmed'),('a','released'),
      ('a','pending'),('a','returning'),('a','ack'),('b','ready');`);
  assert.deepEqual(journal.recovery("a"),{
    sale:true,foreignSale:false,register:true,trade:false,office:false,stock:false,offline:3,reserved:1,
  });
  assert.deepEqual(journal.recovery("b"),{
    sale:false,foreignSale:true,register:false,trade:false,office:false,stock:true,offline:0,reserved:1,
  });
  } finally { journal.close(); }
});
test("rejected checkout keys stay retired across cart edits and a legacy profile restart",t=>{
  const file=join(profile(t),"register.sqlite");
  const key=order.payload.idempotencyKey;
  const cart=[{id:1,quantity:2}],edited=[{id:4,quantity:1}];
  const original=new Journal(file);
  try {
    original.freeze("a",order,cart);
    original.sending("a",order.payload);
    original.reject("a",key);
    original.saveDraft("a",edited,key);
    assert.deepEqual(original.read("a","cart"),{cart:edited,checkoutIdempotencyKey:null});
    original.saveDraft("b",cart,key);
    assert.equal(original.readDraft("b").checkoutIdempotencyKey,key);
    // Simulate a checkpoint written by an older renderer after rejection.
    original.cache("a","cart",{cart:edited,checkoutIdempotencyKey:key});
  } finally { original.close(); }
  const restored=new Journal(file);
  try {
    assert.deepEqual(restored.readDraft("a"),{cart:edited,checkoutIdempotencyKey:null});
    restored.verifyFinish("a",key,false);
    const next={...order,payload:{...order.payload,idempotencyKey:"sale-0002",items:[{variantId:4,quantity:1}]}};
    restored.freeze("a",next,edited);
    restored.sending("a",next.payload);
    restored.saveDraft("a",cart,key);
    assert.deepEqual(restored.pending("a"),next);
    assert.deepEqual(restored.readDraft("a"),{cart:edited,checkoutIdempotencyKey:"sale-0002"});
    restored.confirm("a","sale-0002",reply);
    assert.equal(restored.summary().confirmed,1);
  } finally { restored.close(); }
});
test("delivery stays recoverable until the exact fee and charge lines match",t=>{
  const file=join(profile(t),"register.sqlite");
  const journal=new Journal(file);
  const charges=[{label:"Packing",amount:5}];
  const sale={...order,payload:{...order.payload,charges,reviewedTotal:50,
    delivery:{zoneId:1,quotedFee:10,address:"Private address"}}};
  journal.freeze("scope",sale,[]);
  journal.sending("scope",sale.payload);
  const confirm=(deliveryFee,lines)=>journal.confirm("scope","sale-0001",{...reply,
    receipt:{...reply.receipt,deliveryFee,charges:lines}});
  assert.throws(()=>confirm(9,charges));
  assert.throws(()=>confirm(10,[]));
  assert.deepEqual(journal.pending("scope"),sale);
  confirm(10,charges);
  assert.equal(journal.pending("scope"),null);
  journal.close();
  const db=new DatabaseSync(file);
  assert.doesNotMatch(db.prepare("SELECT record FROM operations").get().record,/Private address/);
  db.close();
});
test("a missing database never replaces a vault or orphaned SQLite sidecars",t=>{
  for(const name of ["device.bin","register.sqlite-wal","register.sqlite-shm","register.sqlite-journal"]) {
    const dir=profile(t), evidence=join(dir,name);
    writeFileSync(evidence,"preserve");
    assert.throws(()=>Journal.openProfile(dir),/Recover/);
    assert.equal(existsSync(join(dir,"register.sqlite")),false);
    assert.equal(readFileSync(evidence,"utf8"),"preserve");
  }
});
test("an established profile cannot initialize a truncated or unversioned database",t=>{
  const dir=profile(t), file=join(dir,"register.sqlite");
  writeFileSync(join(dir,"device.bin"),"synthetic");
  writeFileSync(file,"");
  assert.throws(()=>Journal.openProfile(dir),/Recover/);
  assert.equal(statSync(file).size,0);
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE unrelated(id INTEGER)");
  db.close();
  const bytes=readFileSync(file);
  assert.throws(()=>Journal.openProfile(dir),/recovery/);
  assert.deepEqual(readFileSync(file),bytes);
});
test("a missing vault blocks reuse even before the first cash sale",t=>{
  const dir=profile(t);
  Journal.openProfile(dir).close();
  const db=Journal.openProfile(dir);
  db.cache("a","register-history",{pending:"shift"});
  db.close();
  assert.throws(()=>Journal.openProfile(dir),/Recover/);
  writeFileSync(join(dir,"device.bin"),"synthetic");
  const reopened=Journal.openProfile(dir);
  assert.deepEqual(reopened.read("a","register-history"),{pending:"shift"});
  reopened.close();
});
for (const stage of ["before","during","after","commit"]) test("restart after abrupt exit "+stage,()=>{
  const file=join(mkdtempSync(join(tmpdir(),"ezpos-crash-")),"register.sqlite");
  const child=spawnSync(process.execPath,[join(__dirname,"crash.cjs"),file,stage]);
  assert.equal(child.status,42,child.stderr.toString());
  const db=new Journal(file);
  assert.equal(db.pending("other"),null);
  if (stage==="before"||stage==="during") {
    assert.equal(db.pending("a"),null);
    assert.equal(db.read("a","cart").checkoutIdempotencyKey,null);
    assert.equal(db.remaining("a","lot"),5);
  } else {
    assert.deepEqual(db.pending("a"),order);
    assert.equal(db.remaining("a","lot"),3);
    assert.throws(()=>db.freeze("a",order,[],[{id:"lot",units:2}]));
    const retry=db.sending("a",order.payload);
    assert.equal(retry.first,stage!=="commit");
    if (!retry.first) assert.deepEqual(retry.payload,JSON.parse(readFileSync(file+".accepted")));
    assert.throws(()=>db.sending("a",{...order.payload,items:[]}));
    db.confirm("a",retry.payload.idempotencyKey,reply);
    assert.equal(db.summary().confirmed,1);
    assert.equal(db.pending("a"),null);
    assert.equal(db.remaining("a","lot"),3);
    assert.throws(()=>db.confirm("a",retry.payload.idempotencyKey,reply));
  }
  db.close();
});
test("an isolated WAL backup retains drawer claims and reconciles a lost reply exactly once",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"ezpos-rehearsal-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const live=join(dir,"register.sqlite"),copy=join(dir,"recovery.sqlite");
  const source=new Journal(live);
  const key="sale-0002";
  const next={...order,payload:{...order.payload,idempotencyKey:key}};
  const accepted={sale:{id:2,invoiceNumber:"R-2"},receipt:{...reply.receipt,saleId:2,invoiceNumber:"R-2"}};
  let started;
  try{
    source.freeze("a",order,[]);
    source.sending("a",order.payload);
    source.confirm("a",order.payload.idempotencyKey,reply);
    source.claimDrawer("a",1,"unknown");
    source.freeze("a",next,[]);
    source.sending("a",next.payload);
    const reader=new DatabaseSync(live,{readOnly:true});
    started=performance.now();
    try { await backup(reader,copy); } finally { reader.close(); }
  }finally{source.close();}
  const restored=new Journal(copy);
  try{
    assert.deepEqual(restored.saved("a",1),reply.receipt);
    assert.throws(()=>restored.claimDrawer("a",1,"repeat"));
    assert.equal(restored.pending("replacement"),null);
    assert.deepEqual(restored.pending("a"),next);
    assert.throws(()=>restored.freeze("replacement",order,[]));
    assert.throws(()=>restored.confirm("a",order.payload.idempotencyKey,reply));
    restored.confirm("a",key,accepted);
    assert.throws(()=>restored.confirm("a",key,accepted));
    assert.equal(restored.summary().confirmed,2);
    assert.equal(restored.pending("a"),null);
    t.diagnostic("SQLite backup and verification "+Math.ceil(performance.now()-started)+" ms, "+statSync(copy).size+" bytes");
  }finally{restored.close();}
});

test("invalid, insufficient, expired or reused grants and secret fields cannot produce an operation",()=>{
  const db=new Journal(":memory:");
  const g={id:"lot",variantId:1,units:1,expiresAt:Date.now()+60000};
  db.grant("a",g);
  db.grant("a",{...g,units:10});
  db.grant("a",{...g,id:"old",expiresAt:0});
  for (const debits of [[{id:"lot",units:2}],[{id:"lot",units:1}],[{id:"lot",units:1},{id:"old",units:1}]]) {
    assert.throws(()=>db.freeze("a",order,[],debits));
    assert.equal(db.remaining("a","lot"),1);
    assert.equal(db.pending("a"),null);
  }
  assert.throws(()=>db.freeze("a",{...order,payload:{...order.payload,approvalToken:"private"}},[]));
  assert.throws(()=>db.freeze("a",order,[{installationKey:"private"}]));
  assert.equal(db.summary().recorded,0);
  db.close();
});
test("drawer timeout, paper failure and reprint leave the original receipt intact",()=>{
  const db=new Journal(":memory:");
  db.freeze("a",order,[]);
  db.sending("a",order.payload);
  assert.throws(()=>db.confirm("a","sale-0001",{...reply,receipt:{...reply.receipt,saleId:2}}));
  db.confirm("a","sale-0001",reply);
  db.claimDrawer("a",1,"unknown");
  for(const failure of ["paper out","printer disconnected","timeout"]) {
    const print=()=>{db.saved("a",1);throw Error(failure);};
    assert.throws(print);
    assert.deepEqual(db.saved("a",1),reply.receipt);
    assert.throws(()=>db.claimDrawer("a",1,"repeat"));
  }
  assert.throws(()=>db.saved("other",1));
  assert.equal(db.summary().confirmed,1);
  db.close();
});

test("setup counts offline cash across restarts without changing payment locks",t=>{
  const file=join(profile(t),"register.sqlite");
  let db=new Journal(file);
  try {
    assert.deepEqual(db.setupSummary(),{pending:0,confirmed:0,reserved:0});
    db.freeze("a",order,[]);
    db.sending("a",order.payload);
    db.confirm("a","sale-0001",reply);
    db.offlineStorage().execSync(`CREATE TABLE android_slots(op TEXT PRIMARY KEY,scope TEXT,state TEXT,body TEXT);
      INSERT INTO android_slots VALUES ('1','a','pending','private');`);
    db.close();
    db=new Journal(file);
    assert.deepEqual(db.setupSummary(),{pending:1,confirmed:1,reserved:0});
    assert.equal(db.summary().pending,0);
    assert.equal(db.recovery("a").foreignSale,false);
    db.offlineStorage().execSync(`UPDATE android_slots SET state='ack';
      INSERT INTO android_slots VALUES ('2','b','ready',''),('3','b','released',''),
        ('4','b','returning',''),('5','b','request','');`);
    assert.deepEqual(db.setupSummary(),{pending:3,confirmed:1,reserved:1});
    db.offlineStorage().execSync("UPDATE android_slots SET state=CASE WHEN op='1' THEN 'confirmed' ELSE 'released' END");
    assert.deepEqual(db.setupSummary(),{pending:0,confirmed:2,reserved:0});
    db.freeze("a",{...order,payload:{...order.payload,idempotencyKey:"sale-0002"}},[]);
    assert.deepEqual(db.setupSummary(),{pending:1,confirmed:2,reserved:0});
  } finally { db.close(); }
});

test("setup warns cashiers about an offline payment without exposing its contents",async t=>{
  const vm=require("node:vm");
  const script=readFileSync(join(__dirname,"../src/shell/setup.js"),"utf8");
  const file=join(profile(t),"register.sqlite");
  const db=new Journal(file);
  try {
    const show=async()=>{
      const fields=new Map();
      const document={
        querySelector:()=>({}),querySelectorAll:()=>[],
        getElementById(id){
          if(!fields.has(id)) fields.set(id,{selectedOptions:[],toggleAttribute(){}});
          return fields.get(id);
        },
      };
      const pilot={info:async()=>({...db.setupSummary(),printers:[],version:"test"})};
      await vm.runInNewContext(script,{document,window:{pilot}});
      return document.getElementById("queue").textContent;
    };
    assert.equal(await show(),"0 pending · 0 saved receipts");
    db.offlineStorage().execSync("CREATE TABLE android_slots(scope TEXT,state TEXT,body TEXT); INSERT INTO android_slots VALUES ('a','pending','private'),('b','ready','private')");
    assert.equal(await show(),"1 pending · 0 saved receipts · 1 reserved. Reconnect and check saved payments before taking cash again.");
    db.offlineStorage().execSync("UPDATE android_slots SET state=CASE WHEN state='ready' THEN 'released' ELSE 'confirmed' END");
    assert.equal(await show(),"0 pending · 1 saved receipts");
  } finally { db.close(); }
});
