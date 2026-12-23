import { test } from "node:test";
import assert from "node:assert/strict";
import { basketTradeActions, selectReversalLine, reversalLines, returnQuantity, selectReturnLine, mayConvert, quoteCapabilities, basketLine, verifiedPortion, matchesHold, matchesContext, quotationSplit, blankTrade, editBasket, reviewBasket, tradeCommand } from "../dist/index.js";

test("returns use sold factors, exact weight and never carry quantities to a different pack",()=>{
  const pack={saleItemId:3,quantity:12,remaining:7,packFactor:6};
  assert.deepEqual(selectReturnLine(pack),{line:3,quantity:"",byPack:false,serialIds:[]});
  assert.deepEqual(returnQuantity(pack,{quantity:"১",byPack:true}),{quantity:6,packFactor:6});
  assert.deepEqual(returnQuantity(pack,{quantity:"7"}),{quantity:7});
  for(const quantity of ["2","0","-1","1.5","1e0",""])assert.equal(returnQuantity(pack,{quantity,byPack:true}),undefined);
  assert.equal(returnQuantity(pack,{quantity:"0.5"}),undefined);
  const weight={weighted:true,quantity:1.5,remaining:0.375};
  assert.deepEqual(returnQuantity(weight,{quantity:"০.১২৫"}),{quantity:0.125});
  assert.equal(returnQuantity(weight,{quantity:"0.0001"}),undefined);
  assert.equal(returnQuantity(weight,{quantity:"0.376"}),undefined);
  assert.equal(returnQuantity(weight,{quantity:"1",byPack:true}),undefined);
  const cmd=tradeCommand({...blankTrade,action:"return",line:3,quantity:"1",byPack:true,pin:"1234",reason:"Unopened"},
    {items:[],shiftId:1,total:0,customerId:null},{lines:[pack],invoice:"T",saleId:2});
  assert.equal(cmd.quantity,6);
  assert.equal(cmd.packFactor,6);
});

test("one return combines a sold box and a weight without stale quantities or duplicate lines",()=>{
  const box={saleItemId:2,quantity:3,remaining:3,packFactor:3};
  const scale={saleItemId:3,quantity:0.5,remaining:0.375,weighted:true};
  const invoice={multiLine:true,invoice:"TEST",saleId:3,lines:[box,scale]};
  const basket={items:[],total:0,shiftId:4,customerId:null};
  const form={...blankTrade,action:"return",line:2,quantity:"1",byPack:true,pin:"1234",reason:"Unopened"};
  const {next}=reversalLines(invoice,form);
  assert.equal(next.pin,"");
  assert.equal(next.byPack,false);
  const current={...form,...next,line:3,quantity:"০.১২৫",pin:"1234"};
  const staged=reversalLines(invoice,current);
  assert.deepEqual(staged.available,[scale]);
  assert.equal(staged.rows[0].quantity,3);
  assert.equal(staged.next,undefined);
  const cmd=tradeCommand(current,basket,invoice);
  assert.equal(cmd.quantity,3);
  assert.equal(cmd.packFactor,3);
  assert.deepEqual(cmd.additional,[{saleItemId:3,quantity:0.125}]);
  assert.throws(()=>tradeCommand({...current,line:2},basket,invoice));
  assert.throws(()=>tradeCommand(current,basket,{...invoice,multiLine:false}));
  assert.throws(()=>tradeCommand(current,basket,{...invoice,lines:[{...box,remaining:2},scale]}));
  const single=tradeCommand({...current,...staged.rows[0].remove,pin:"1234"},basket,invoice);
  assert.equal(single.saleItemId,3);
  assert.equal(single.additional,undefined);
});

test("exchanges restrict selections to untouched lines and bind weighed replacements to a reviewed basket",()=>{
  const lines=[1,2,3].map(id=>({saleItemId:id,quantity:2,remaining:id===3?1:2}));
  const invoice={multiLine:true,invoice:"TEST",saleId:3,lines};
  const basket={items:[{variantId:7,quantity:0.75,uomConversionId:null}],total:75,shiftId:4,customerId:9};
  const form={...blankTrade,action:"exchange",line:1,amount:"8",pin:"1234",reason:"Change"};
  const {available,next}=reversalLines(invoice,form);
  assert.equal(available.length,2);
  assert.equal(next.amount,"");
  const current={...form,...next,line:2,amount:"5",pin:"1234"};
  const cmd=tradeCommand(current,basket,invoice);
  assert.equal(cmd.reviewedTotal,75);
  assert.equal(cmd.customerId,9);
  assert.equal(cmd.difference,5);
  assert.deepEqual(cmd.additional,[2]);
  assert.throws(()=>tradeCommand({...current,line:3},basket,invoice));
  assert.throws(()=>tradeCommand(form,basket,{...invoice,multiLine:false}));
});

test("partial exchanges preserve stock units, reset settlement and require available quantities",()=>{
  const box={saleItemId:1,canExchangePart:true,quantity:6,remaining:6,packFactor:3};
  const tea={saleItemId:2,canExchangePart:true,quantity:1,remaining:0.5,weighted:true};
  const invoice={multiLine:true,invoice:"TEST",saleId:3,lines:[box,tea]};
  const basket={items:[{variantId:7,quantity:1,uomConversionId:null}],total:35,shiftId:4,customerId:null};
  const form={...blankTrade,action:"exchange",line:1,pin:"1234",amount:"10",reason:"Change"};
  const {toggle}=reversalLines(invoice,form);
  assert.deepEqual(toggle,{partial:true,byPack:false,serialIds:[],quantity:"",pin:"",amount:""});
  const part={...form,...toggle,byPack:true,quantity:"১"};
  const {next}=reversalLines(invoice,part);
  assert.equal(next.partial,false);
  assert.equal(next.byPack,false);
  const select=selectReversalLine("exchange",tea);
  assert.equal(select.partial,true);
  assert.equal(select.quantity,"");
  const current={...form,...next,...select,quantity:"০.১২৫",pin:"1234",amount:"−২.৫০"};
  const rows=reversalLines(invoice,current);
  assert.equal(rows.rows[0].quantity,3);
  assert.equal(rows.toggle,undefined);
  const cmd=tradeCommand(current,basket,invoice);
  assert.equal(cmd.reviewedTotal,35);
  assert.equal(cmd.difference,-2.5);
  assert.deepEqual(cmd.partial,[{saleItemId:1,quantity:3,packFactor:3},{saleItemId:2,quantity:0.125}]);
  assert.throws(()=>tradeCommand({...current,quantity:"0.501"},basket,invoice));
  assert.throws(()=>tradeCommand({...current,partial:false},basket,invoice));
  assert.throws(()=>tradeCommand(current,basket,{...invoice,lines:[{...box,canExchangePart:false},tea]}));
  assert.equal(tradeCommand(form,basket,invoice).partial,undefined);
});

test("tracked exchange quotes preserve exact batches and serials",()=>{
  const pack={variantId:1,quantity:1,uomConversionId:13};
  const batch={variantId:2,quantity:2,uomConversionId:null,batchId:4};
  const unit={variantId:3,quantity:2,uomConversionId:null,serialNumbers:["SN-A","SN-B"]};
  const order={items:[pack,batch,unit],shiftId:3,total:85,customerId:null};
  const original={saleId:5,invoice:"RC",multiLine:true,lines:[{saleItemId:9,quantity:1,remaining:1}]};
  const form={...blankTrade,action:"exchange",line:9,pin:"142857",reason:"Size",amount:"45"};
  const cmd=tradeCommand(form,order,original);
  assert.equal(cmd.reviewedTotal,85);
  assert.equal(cmd.customerId,null);
  assert.deepEqual(cmd.replacements,order.items);
  for(const items of [[batch,batch],[{...unit,serialNumbers:["SN-A","SN-A"]}],
    [{...unit,quantity:1}],[{...unit,batchId:4}],[{...unit,uomConversionId:13}],
    [{...batch,quantity:1.5}],[{...unit,serialNumbers:[" ","SN-B"]}]]){
    assert.throws(()=>tradeCommand(form,{...order,items},original));
  }
  assert.throws(()=>tradeCommand(form,{...order,total:0},original));
});

test("verified payments keep selected stock, require new server support and allow walk-ins",()=>{
  const items=[{variantId:2,quantity:1,uomConversionId:null,batchId:14},
    {variantId:3,quantity:2,uomConversionId:null,serialNumbers:["A","B"]}];
  const order={items,shiftId:3,total:100,customerId:null};
  const rights={trackedVerifiedPayment:true};
  assert.deepEqual(basketTradeActions(order,{card:true,bangla_qr:true}),[]);
  assert.deepEqual(basketTradeActions(order,rights),["card","bangla_qr"]);
  for (const action of ["card","bangla_qr"]) {
    const form={...blankTrade,action,amount:"20"};
    assert.deepEqual(tradeCommand(form,order),{...order,action,cash:20});
    assert.throws(()=>tradeCommand({...form,amount:"100"},order));
    for(const patch of [{total:0},{items:[items[0],items[0]]},{items:[{...items[1],serialNumbers:["A","A"]}]},
      {delivery:{zoneId:1,quotedFee:5}},{charges:[{label:"Extra",amount:0}]},
      {items:[{...items[0],priceOverride:{unitPrice:12,reason:" "}}]}])
      assert.throws(()=>tradeCommand(form,{...order,...patch}));
  }
});

test("tracked price overrides require separate server support and keep the reviewed price and reason",()=>{
  const priceOverride={unitPrice:21.50,reason:"Price match"};
  const items=[{variantId:2,quantity:1,uomConversionId:null,batchId:11,priceOverride},
    {variantId:3,quantity:1,uomConversionId:null,serialNumbers:["SN-2"]}];
  const order={items,shiftId:3,total:46.50,customerId:11};
  const old={trackedCustomerPayment:true,trackedVerifiedPayment:true,trackedExtras:true,trackedExchange:true};
  assert.deepEqual(basketTradeActions(order,old),[]);
  const rights={...old,trackedPriceOverride:true};
  const actions=["due","store_credit","loyalty_points","card","bangla_qr"];
  assert.deepEqual(basketTradeActions(order,rights),actions);
  const extra={...order,charges:[{label:"Pack",amount:2}],total:48.50};
  assert.deepEqual(basketTradeActions(extra,{...rights,trackedExtras:false}),[]);
  assert.deepEqual(basketTradeActions(extra,rights),actions);
  for(const action of actions){
    const form={...blankTrade,action,amount:"6.50"};
    const pay=tradeCommand(form,order,undefined,{rate:2,min:1,max:20});
    assert.deepEqual(pay.items,items);
    assert.equal(pay.cash,6.50);
  }
  for(const change of [{unitPrice:0},{unitPrice:2.555},{unitPrice:Infinity},{reason:" "},{reason:"x".repeat(301)}])
    assert.throws(()=>tradeCommand({...blankTrade,action:"card"},{...order,items:[
      {...items[0],priceOverride:{...priceOverride,...change}},items[1]]}));
  assert.deepEqual(basketTradeActions(order,{...rights,exchangePriceOverride:true}),[...actions,"exchange"]);
  assert.deepEqual(basketTradeActions(extra,{...rights,exchangePriceOverride:true}),actions);
});

test("tracked packages bind whole pieces and the override to reviewed exchanges",()=>{
  const serial={variantId:8,quantity:1,uomConversionId:3,trackedPackSize:2,serialNumbers:["A","B"]};
  const lot={variantId:9,quantity:2,uomConversionId:5,trackedPackSize:3,batchId:10,
    priceOverride:{unitPrice:30,reason:"Box rate"}};
  const order={items:[serial,lot],shiftId:3,total:80,customerId:null};
  const old={trackedExchange:true,trackedPriceOverride:true,trackedVerifiedPayment:true};
  assert.deepEqual(basketTradeActions(order,old),[]);
  assert.deepEqual(basketTradeActions(order,{...old,trackedPacks:true}),["card","bangla_qr"]);
  assert.deepEqual(basketTradeActions(order,{...old,trackedPacks:true,exchangePriceOverride:true}),["card","bangla_qr","exchange"]);
  const original={saleId:5,invoice:"RC",multiLine:true,lines:[{saleItemId:9,quantity:1,remaining:1}]};
  const form={...blankTrade,action:"exchange",line:9,pin:"142857",reason:"Size",amount:"40"};
  const cmd=tradeCommand(form,order,original);
  assert.equal(cmd.reviewedTotal,80);
  assert.deepEqual(cmd.replacements,order.items);
  for(const invalid of [{trackedPackSize:1},{trackedPackSize:undefined},{trackedPackSize:2.5},{quantity:2},{uomConversionId:null}])
    assert.throws(()=>tradeCommand(form,{...order,items:[{...serial,...invalid}]},original));
  const paid={...order,total:81,charges:[{label:"Fee",amount:1}]};
  const rights={...old,trackedExtras:true,trackedPacks:true,exchangePriceOverride:true};
  assert.ok(!basketTradeActions(paid,rights).includes("exchange"));
  assert.ok(basketTradeActions(paid,{...rights,exchangeCharges:true}).includes("exchange"));
  assert.deepEqual(tradeCommand(form,paid,original).charges,paid.charges);
  assert.throws(()=>tradeCommand(form,{...paid,charges:[{label:"",amount:1}]},original));
});

test("partial tracked packs bind the exact remaining pieces to returns and exchanges",()=>{
  const box={saleItemId:3,quantity:4,remaining:3,packFactor:2,canExchangePart:true,
    returnSerials:[1,3,4].map(id=>({id,code:"SN"+id}))};
  const invoice={saleId:1,invoice:"SN",multiLine:true,lines:[box,{saleItemId:4,quantity:1,remaining:1}]};
  const basket={items:[],total:0,shiftId:1,customerId:null};
  const form={...blankTrade,action:"return",line:3,byPack:true,quantity:"1",pin:"1234",reason:"Wrong size"};
  for(const serialIds of [[],[1],[1,1],[1,2],[1,3,4]]){
    assert.equal(reversalLines(invoice,{...form,serialIds}).next,undefined);
    assert.throws(()=>tradeCommand({...form,serialIds},basket,invoice));
  }
  const first=reversalLines(invoice,form).serialChoices[2].change;
  assert.equal(first.pin,"");
  const second=reversalLines(invoice,{...form,...first}).serialChoices[0].change;
  const chosen={...form,serialIds:second.serialIds};
  const {next}=reversalLines(invoice,chosen);
  assert.deepEqual(next.serialIds,[]);
  const cmd=tradeCommand({...chosen,...next,line:4,quantity:"1",pin:"1234"},basket,invoice);
  assert.deepEqual(cmd.serialIds,[4,1]);
  assert.equal(cmd.quantity,2);
  const swap=tradeCommand({...chosen,action:"exchange",partial:true,byPack:false,serialIds:[3],amount:"5"},
    {...basket,items:[{variantId:5,quantity:1}],total:25},invoice);
  assert.deepEqual(swap.partial,[{saleItemId:3,quantity:1,serialIds:[3]}]);
});

test("tracked customer payments need a customer and current server support and retain each selection",()=>{
  const items=[{variantId:2,quantity:1,uomConversionId:null,batchId:11},
    {variantId:3,quantity:1,uomConversionId:null,serialNumbers:["SN-2"]}];
  const order={items,shiftId:3,total:45,customerId:11};
  const rights={trackedCustomerPayment:true};
  const actions=["due","store_credit","loyalty_points"];
  assert.deepEqual(basketTradeActions(order),[]);
  assert.deepEqual(basketTradeActions(order,{trackedExchange:true}),["exchange"]);
  assert.deepEqual(basketTradeActions(order,rights),actions);
  assert.deepEqual(basketTradeActions({...order,customerId:null},rights),[]);
  for(const action of actions){
    const form={...blankTrade,action,amount:"৫"};
    const pay=tradeCommand(form,order,undefined,{rate:2,min:1,max:20});
    assert.deepEqual(pay.items,items);
    assert.equal(pay.cash,5);
    if(action==="loyalty_points") assert.equal(pay.points,20);
    for(const patch of [{customerId:null},{total:0},{charges:[{label:"Extra",amount:-1}]},
      {items:[items[0],items[0]]},{items:[{...items[1],quantity:2}]}])
      assert.throws(()=>tradeCommand(form,{...order,...patch},undefined,{rate:2,min:1,max:20}));
  }
});

test("tracked delivery and pickup charges require a capable server and retain the reviewed selection",()=>{
  const items=[{variantId:2,quantity:1,uomConversionId:null,batchId:11},
    {variantId:3,quantity:1,uomConversionId:null,serialNumbers:["SN-2"]}];
  const delivery={name:"Lab",phone:"01700000000",address:"Test lane",zoneId:2,quotedFee:10};
  const charges=[{label:"Packing",amount:3.5},{label:"Handling",amount:1.5}];
  const basket={items,shiftId:3,customerId:11,total:60,delivery,charges};
  const older={trackedCustomerPayment:true,trackedVerifiedPayment:true,trackedExchange:true};
  const rights={...older,trackedExtras:true};
  const methods=["due","store_credit","loyalty_points","card","bangla_qr"];
  for(const order of [basket,{...basket,delivery:undefined,total:50},{...basket,charges:undefined,total:55}]){
    assert.deepEqual(basketTradeActions(order,older),[]);
    assert.deepEqual(basketTradeActions(order,rights),methods);
    assert.deepEqual(basketTradeActions({...order,customerId:null},rights),methods.slice(3));
    for(const action of methods){
      const cmd=tradeCommand({...blankTrade,action,amount:"10"},order,undefined,{rate:2,min:1,max:30});
      assert.deepEqual(cmd.items,items);
      assert.deepEqual(cmd.delivery,order.delivery);
      assert.deepEqual(cmd.charges,order.charges);
      assert.equal(cmd.total,order.total);
      if(action==="loyalty_points") assert.equal(cmd.points,(order.total-10)/2);
    }
    assert.throws(()=>tradeCommand({...blankTrade,action:"exchange"},order));
  }
  for(const patch of [{delivery:{...delivery,quotedFee:undefined}},{delivery:{...delivery,phone:"bad"}},
    {delivery:{...delivery,address:"ss"}},{charges:[{label:" ",amount:1}]},{charges:Array(21).fill(charges[0])},
    {charges:[{label:"Test",amount:0.123}]}])
    assert.throws(()=>tradeCommand({...blankTrade,action:"card"},{...basket,...patch}));
});

test("packaged quotation conversion needs a capable register and empty basket",()=>{
  const quote={packaged:true,advanced:true,status:"accepted",total:26.99};
  const menu={convert:true,shiftId:3};
  assert.equal(mayConvert(menu,quote,true),false);
  assert.equal(mayConvert({...menu,packQuotes:true},quote,true),true);
  assert.equal(mayConvert({...menu,packQuotes:true},quote,false),false);
  assert.deepEqual(quoteCapabilities(quote),{advanced:true,packs:true});
  assert.deepEqual(quoteCapabilities({}),{});
  assert.equal(mayConvert(menu,{...quote,packaged:false},true),true);
});
test("a delayed hold never clears a different pack or changed factor",()=>{
  const line=basketLine(3,{quantity:2,uomConversionId:4,conversionFactor:6});
  assert.ok(matchesHold([line],[{...line}]));
  assert.ok(!matchesHold([line],[{...line,conversionFactor:8}]));
  assert.ok(!matchesHold([line],[{variantId:3,quantity:2}]));
});
test("QR limits and cash splits use only the provider portion",()=>{
  const gateways={card:true,bangla_qr:true,split:true};
  assert.deepEqual(verifiedPortion(30,"","card",gateways),{balance:30,cash:0});
  assert.deepEqual(verifiedPortion(30.05,"20.05","bangla_qr",gateways),{balance:10,cash:20.05});
  for(const cash of ["20.06","30","1e1","1.111","-2"]) assert.equal(verifiedPortion(30.05,cash,"bangla_qr",gateways),undefined);
  assert.equal(verifiedPortion(30,"2","card",{...gateways,split:false}),undefined);
  assert.equal(verifiedPortion(30,"","card",{...gateways,card:false}),undefined);
});

test("split quotation payments use cents, permissions and the reviewed point limits",()=>{
  const methods={due:true,store_credit:false,loyalty_points:true,redemption:{rate:2,min:2,max:5}};
  for(const value of ["0","-1","1e1","20.00","0.001","NaN",""]) assert.equal(quotationSplit(20,value,"due",methods),undefined);
  assert.equal(quotationSplit(20,"10","store_credit",methods),undefined);
  assert.equal(quotationSplit(20,"9","loyalty_points",methods),undefined);
  assert.equal(quotationSplit(20,"19","loyalty_points",methods),undefined);
  assert.equal(quotationSplit(20,"10","loyalty_points",methods).payment.points,5);
  assert.equal(quotationSplit(20.11,"20.01","due",methods).balance,0.10);
});
test("hold acknowledgement compares the customer, recipient and every charge",()=>{
  const delivery={zoneId:5,name:"Buyer",phone:"01700000000",address:"Lab lane"};
  const saved={delivery,customer:{id:3},charges:[{label:"Pack",amount:2}]};
  assert.ok(matchesContext(3,{...saved,delivery:{...delivery,phone:"+88 01700000000"}},saved));
  assert.ok(!matchesContext(null,saved,saved));
  assert.ok(!matchesContext(3,{...saved,delivery:{...delivery,address:"New lane"}},saved));
  assert.ok(!matchesContext(3,{...saved,charges:[]},saved));
});

test("only weight rows accept fractional quantities at scale precision",()=>{
  const draft=editBasket([{quantity:1},{quantity:2}]);
  draft.lines[0].quantity="০.৩৭৫";
  assert.equal(reviewBasket(draft,false,[true,false]).lines[0].quantity,0.375);
  assert.throws(()=>reviewBasket(draft,true,[false,true]));
  for(const input of ["0","-1","0.0001","1e2","0.1255","99999.001"]){
    draft.lines[0].quantity=input;
    assert.throws(()=>reviewBasket(draft,true,[true,false]));
  }
});
test("delivery tenders carry the quoted fee, packing and unit override",()=>{
  const basket={shiftId:1,customerId:3,total:45,
    delivery:{zoneId:2,quotedFee:10,name:"Lab",phone:"01700000000",address:"Lab lane"},
    charges:[{label:"Packing",amount:5}],
    items:[{variantId:2,quantity:0.375,uomConversionId:null,priceOverride:{unitPrice:80,reason:"Lab rate"}}]};
  for(const action of ["card","bangla_qr","due","store_credit","loyalty_points"]){
    const cmd=tradeCommand({...blankTrade,action,amount:"5"},basket,undefined,{rate:2,min:1,max:45});
    assert.equal(cmd.cash,5);
    assert.deepEqual(cmd.delivery,basket.delivery);
    assert.deepEqual(cmd.charges,basket.charges);
    assert.deepEqual(cmd.items,basket.items);
  }
  assert.throws(()=>tradeCommand({...blankTrade,action:"exchange"},basket));
  assert.throws(()=>tradeCommand({...blankTrade,action:"due"},{...basket,delivery:{zoneId:2}}));
});

test("adjusted tenders preserve the reviewed basket or stop before collecting money", () => {
  const basket = {
    shiftId:1, customerId:3, total:83, couponCode:"SPRING",
    items:[{variantId:2, quantity:1, uomConversionId:null, discount:{type:"percentage",value:10}}],
  };
  for (const action of ["due","store_credit","loyalty_points"]) {
    const command = tradeCommand({...blankTrade,action,amount:"3"},basket,undefined,{rate:2,min:1,max:45});
    assert.equal(command.total,83);
    assert.equal(command.cash,3);
    assert.equal(command.couponCode,"SPRING");
    assert.deepEqual(command.items,basket.items);
    if (action==="loyalty_points") assert.equal(command.points,40);
  }
  for (const action of ["card","bangla_qr"]) {
    const pay=tradeCommand({...blankTrade,action,amount:"3"},basket);
    assert.equal(pay.total,83);
    assert.equal(pay.couponCode,"SPRING");
    assert.deepEqual(pay.items,basket.items);
  }
  const swap=tradeCommand({...blankTrade,action:"exchange",pin:"1234",reason:"Size",line:6,amount:"5"},
    basket,{saleId:7,invoice:"INV",lines:[{saleItemId:6,quantity:1,remaining:1}]});
  assert.equal(swap.reviewedTotal,83);
  assert.equal(swap.customerId,3);
  assert.equal(swap.couponCode,"SPRING");
  assert.deepEqual(swap.replacements,basket.items);
  assert.throws(()=>tradeCommand({...blankTrade,action:"card"},{...basket,total:0}),/review/i);
  assert.ok(matchesHold(basket.items,basket.items,basket,basket));
  assert.equal(matchesHold(basket.items,basket.items,basket,{}),false);
  assert.equal(matchesHold(basket.items,[{...basket.items[0],discount:undefined}]),false);
});

test("acknowledging a hold requires the exact batch, serials and price instruction", () => {
  const items=[{variantId:1,quantity:1,batchId:3,priceOverride:{unitPrice:9,reason:"Match"}},
    {variantId:2,quantity:2,serialNumbers:["A","B"]}];
  assert.ok(matchesHold(items,structuredClone(items)));
  for(const patch of [{batchId:5},{priceOverride:{unitPrice:9,reason:"Other"}},{priceOverride:{unitPrice:10,reason:"Match"}}])
    assert.equal(matchesHold(items,[{...items[0],...patch},items[1]]),false);
  assert.equal(matchesHold(items,[items[0],{...items[1],serialNumbers:["A","C"]}]),false);
});

test("draft edits preserve the source, accept Bengali numbers and remove only selected rows", () => {
  const source = [{quantity:1,discount:{type:"fixed",value:2}}, {quantity:4}];
  const draft = editBasket(source);
  draft.lines[0].quantity = "১২";
  draft.lines[0].reduction.value = "১.২৫";
  draft.lines[1].remove = true;
  draft.coupon = " win13 ";
  assert.deepEqual(reviewBasket(draft,true), {
    lines:[{quantity:12,discount:{type:"fixed",value:1.25}},null],
    pricing:{couponCode:"WIN13"},
  });
  assert.equal(source[0].discount.value,2);
  assert.equal(source[0].quantity,1);
  draft.lines[1].remove = false;
  assert.deepEqual(reviewBasket(draft,true).lines[1],{quantity:4});
});

test("edits reject invalid quantities, mixed basket discounts, unauthorized discounts and empty baskets", () => {
  const draft = editBasket([{quantity:2}]);
  for (const quantity of ["0","1.5","-2","1e2","100000"]) {
    draft.lines[0].quantity = quantity;
    assert.throws(()=>reviewBasket(draft,true));
  }
  draft.lines[0].quantity="1";
  for (const value of ["100.01","0.001","NaN","-1"]) {
    draft.reduction.value=value;
    assert.throws(()=>reviewBasket(draft,true));
  }
  draft.reduction.value="10";
  assert.throws(()=>reviewBasket(draft,false),/permission/);
  draft.coupon="OFFER";
  assert.throws(()=>reviewBasket(draft,true),/coupon/);
  draft.reduction.value="";
  assert.equal(reviewBasket(draft,false).pricing.couponCode,"OFFER");
  draft.lines[0].remove=true;
  assert.throws(()=>reviewBasket(draft,true),/Clear basket/);
});
