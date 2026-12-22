import { test } from "node:test";
import assert from "node:assert/strict";
import { blankTrade, editBasket, reviewBasket, tradeCommand } from "../dist/index.js";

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
  for (const action of ["card","bangla_qr","exchange"])
    assert.throws(()=>tradeCommand({...blankTrade,action},basket),/adjustments/);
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
