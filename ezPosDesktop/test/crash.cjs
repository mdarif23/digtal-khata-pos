const { Journal }=require("../build/journal.cjs");
const fs=require("node:fs");
const [file,stage]=process.argv.slice(2);
const db=new Journal(file);
const order={kind:"sale",version:1,scope:"cart:1",destination:"ezpos://register/api",
  payload:{idempotencyKey:"sale-0001",items:[{variantId:1,quantity:2}],payments:[{method:"cash",amount:50}]}};
const cart=[{id:1,quantity:2}];
db.cache("a","cart",{cart,checkoutIdempotencyKey:null});
db.grant("a",{id:"lot",variantId:1,units:5,expiresAt:Date.now()+60000});
if (stage==="during") db.cache=()=>process.exit(42);
if (stage!=="before") db.freeze("a",order,cart,[{id:"lot",units:2}]);
if (stage==="commit") {
  const frozen=db.sending("a",order.payload);
  fs.writeFileSync(file+".accepted",JSON.stringify(frozen.payload),{flush:true});
}
// Abrupt process exit, no close/checkpoint or application cleanup.
process.exit(42);
