import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { TradeDialog } from "../TradeDialog";
import { WindowsCustomer } from "../WindowsCustomer";

const {post,get}=vi.hoisted(()=>({post:vi.fn(),get:vi.fn()}));
vi.mock("@/api/axios",()=>({ default:{post,get} }));
vi.mock("@/store/useCustomerStore",()=>({
  useCustomerStore:(select:(s:unknown)=>number)=>select({showCustomerInfo:{id:5}}),
}));
const reply=(data:unknown)=>({data:{data}});
afterEach(()=>{
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.each(["loyalty_points","store_credit"])("reviews and confirms a Windows %s split",async action=>{
  vi.stubGlobal("ezposDesktop",{terminalId:9});
  const user=userEvent.setup();
  const finish=vi.fn();
  get.mockResolvedValue(reply({id:7,terminalId:9}));
  post.mockImplementation(async (_path,cmd)=>{
    if(cmd.action==="local") return reply({});
    if(cmd.action==="status") return reply({store_credit:true,loyalty_points:true,split:true,redemption:{rate:2,min:2,max:10}});
    return reply({...cmd,redeemed:16,due:0,invoice:"INV-900",saleId:900,status:"completed"});
  });
  render(<TradeDialog blocked={false} finish={finish} basket={()=>({
    customerId:5,total:20,items:[{variantId:2,quantity:1,uomConversionId:null}],
  })}/>);
  await user.click(screen.getByRole("button",{name:"Payments & returns"}));
  await user.click(await screen.findByRole("button",{name:action==="loyalty_points"?"Redeem loyalty points":"Pay with store credit"}));
  await user.type(screen.getByLabelText(/Cash portion/),"4");
  if(action==="loyalty_points") expect(screen.getByText(/8 points/)).toBeTruthy();
  expect(finish).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button",{name:/Confirm/}));
  expect(await screen.findByText("INV-900")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action,shiftId:7,customerId:5,cash:4,total:20,key:expect.any(String),
    ...(action==="loyalty_points" && {points:8}),
  }));
  expect(finish).toHaveBeenCalledTimes(1);
});

it.each(["tenders", "due"])("signals a compatible reader only for pending tenders, recovering %s", async action => {
  vi.stubGlobal("ezposDesktop",{terminalId:9});
  const user=userEvent.setup(), finish=vi.fn();
  const pending={action, key:"pending-35", shiftId:7, cash:0, total:20};
  let recovered=false;
  post.mockImplementation(async (_,cmd)=>{
    if(cmd.action==="local") return reply(recovered ? {} : {pending});
    recovered=true;
    return reply({...pending, due:action==="due" ? 20 : 0, saleId:31, invoice:"INV-31", status:"completed"});
  });
  render(<TradeDialog blocked finish={finish} basket={()=>({customerId:null,total:0,items:[]})}/>);
  await user.click(await screen.findByRole("button",{name:"Check original transaction"}));
  expect(await screen.findByText("INV-31")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/trade",{
    action:"recover",key:pending.key,...(action==="tenders" && {tenders:true}),
  });
  expect(finish).toHaveBeenCalledTimes(1);
});

async function openTender(customerId:number|null = 5, split = true, commission = false) {
  vi.stubGlobal("ezposDesktop",{terminalId:9});
  const user=userEvent.setup();
  const finish=vi.fn();
  const items=[{variantId:2,quantity:1,uomConversionId:null}];
  get.mockResolvedValue(reply({id:7,terminalId:9}));
  post.mockImplementation(async (_path,cmd)=>{
    if(cmd.action==="local") return reply({});
    if(cmd.action==="status") return reply({
      ...(commission && {commission:{required:true,people:[{userId:2,fullName:"Ada"},{userId:8,fullName:"Bela"}]}}),
      split, tenders:true, pricingReview:true, gift_card:true, due:true, store_credit:true, loyalty_points:true,
      redemption:{rate:2,min:1,max:10},
    });
    if(cmd.action==="previewPricing") return reply({
      total:21,vat:1,usesTaxRules:false,review:"REVIEW",belowMinimum:true,
    });
    return reply({action:cmd.action,invoice:"INV-35",status:"completed",saleId:35,cash:cmd.cash,total:cmd.total,
      due:cmd.tenders.find((row:{method:string})=>row.method==="due")?.amount ?? 0, tenders:cmd.tenders});
  });
  render(<TradeDialog blocked={false} finish={finish} basket={()=>({customerId,total:20,items})}/>);
  const click=async(name:string)=>user.click(await screen.findByRole("button",{name}));
  await click("Payments & returns");
  await click("Gift card, split and reviewed cash");
  const type=async(label:string,value:string)=>user.type(await screen.findByLabelText(label),value);
  return {click, type, finish, user, items};
}

it("checks required salesperson shares before accepting a gift payment", async ()=>{
  const {type,click,user,finish}=await openTender(null,false,true);
  await type("Gift card amount","20");
  await type("Gift card code","ABCD-EFGH-JKLM");
  const confirm=screen.getByRole("button",{name:"Confirm payment"});
  expect(confirm.hasAttribute("disabled")).toBe(true);
  await user.selectOptions(screen.getByRole("combobox",{name:"Sale salesperson"}),"2");
  await user.selectOptions(screen.getByRole("combobox",{name:"Share commission with"}),"8");
  const share=screen.getByLabelText("Primary commission %");
  await user.clear(share);
  expect(confirm.hasAttribute("disabled")).toBe(true);
  await user.type(share,"62.5");
  expect(screen.getByText(/Second share · 37.50%/)).toBeTruthy();
  await click("Confirm payment");
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    commission:{shares:[{userId:2,shareBps:6250},{userId:8,shareBps:3750}]},
  }));
  expect(finish).toHaveBeenCalledTimes(1);
});

it("redeems a gift card for a walk-in without customer or split access", async ()=>{
  const {type,click,finish}=await openTender(null,false);
  for(const label of ["Cash amount","Store credit amount","Loyalty value","Leave due"])
    expect(screen.queryByLabelText(label)).toBeNull();
  await type("Gift card amount","20");
  await type("Gift card code","ABCD-EFGH-JKLM");
  expect(screen.getByLabelText("Gift card code").getAttribute("type")).toBe("password");
  await click("Confirm payment");
  expect(await screen.findByText("Gift card · 20.00")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action:"tenders",cash:0,total:20,customerId:null,tenders:[{method:"gift_card",amount:20,code:"ABCDEFGHJKLM"}],
  }));
  expect(screen.queryByLabelText("Gift card code")).toBeNull();
  expect(finish).toHaveBeenCalledTimes(1);
});

it("prices the split first, clears outdated amounts and requires fresh approval after changing a tender", async ()=>{
  const {type,click,finish,user}=await openTender();
  await type("Gift card amount","20");
  await type("Gift card code","ABCD-EFGH-JKLM");
  await type("Manual VAT % (optional)","5");
  expect(screen.queryByLabelText("Gift card code")).toBeNull();
  await click("Review prices and VAT");
  expect(await screen.findByText(/Reviewed total 21.00/)).toBeTruthy();
  expect(screen.getByText(/PIN approves all applicable exceptions.*customers\.manage_credit/)).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith("/auth/device/trade",{
    action:"previewPricing",vatPercent:5,customerId:5,shiftId:7,items:[{variantId:2,quantity:1,uomConversionId:null}],
  });
  await type("Gift card amount","8");
  await type("Gift card code","ABCD-EFGH-JKLM");
  await type("Store credit amount","5");
  await type("Loyalty value","4");
  await type("Approval reason","Price match");
  await type("Manager user ID (blank for current manager)","9");
  await type("Pricing manager PIN","198234");
  await type("Leave due","4");
  expect((screen.getByLabelText("Pricing manager PIN") as HTMLInputElement).value).toBe("");
  expect((screen.getByRole("button",{name:"Confirm payment"}) as HTMLButtonElement).disabled).toBe(true);
  await type("Pricing manager PIN","198234");
  await user.click(screen.getByRole("button",{name:"Confirm payment"}));
  expect(await screen.findByText("INV-35")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action:"tenders",total:21,cash:0,customerId:5,vatPercent:5,pricingReview:"REVIEW",
    pricingManagerId:9,pricingReason:"Price match",pricingPin:"198234",tenders:[
      {method:"gift_card",amount:8,code:"ABCDEFGHJKLM"},{method:"store_credit",amount:5},
      {method:"loyalty_points",amount:4,points:2},{method:"due",amount:4},
    ],
  }));
  expect(finish).toHaveBeenCalledTimes(1);
});

it("refuses a different same-value basket before sending the gift code", async ()=>{
  const {type,click,items,finish}=await openTender();
  await type("Gift card amount","20");
  await type("Gift card code","ABCD-EFGH-JKLM");
  items[0]!.variantId=3;
  await click("Confirm payment");
  expect(await screen.findByText(/The basket changed/)).toBeTruthy();
  expect(JSON.stringify(post.mock.calls)).not.toContain("ABCDEFGHJKLM");
  expect(finish).not.toHaveBeenCalled();
});

it("loads older Windows customer transactions with the last visible invoice ID",async()=>{
  const user=userEvent.setup();
  post.mockImplementation(async (_path,cmd)=>reply({
    points:null,credit:null,storeCredit:null,products:null,
    history:{entries:[{id:cmd.before?2:3,invoice:cmd.before?"INV-2":"INV-3",date:"2026-12-22",
      status:"completed",total:20,due:0,refunded:0,payments:[{method:"store_credit",amount:20}]}],more:!cmd.before},
  }));
  render(<WindowsCustomer add={vi.fn()}/>);
  await user.click(screen.getByText("Customer balances and Buy again"));
  await user.click(await screen.findByText("Older transactions"));
  await waitFor(()=>expect(screen.getByText(/INV-2/)).toBeTruthy());
  expect(post).toHaveBeenLastCalledWith("/auth/device/register/lookup",{action:"customer",customerId:5,before:3},expect.anything());
  expect(screen.queryByText(/INV-3/)).toBeNull();
});

async function openReversal(
  action: "Return items" | "Exchange" | "Void sale",
  overrides: Record<string,unknown> = {},
  {legacy = false, difference = 5, returnTotal = 15} = {},
) {
  vi.stubGlobal("ezposDesktop",{terminalId:9});
  const user = userEvent.setup();
  const finish = vi.fn();
  get.mockResolvedValue(reply({id:7,terminalId:9}));
  const line = {
    saleItemId:42, name:"Mug", sku:"M1", quantity:2, remaining:2,
    returnSerials:[{id:21,code:"A21"},{id:22,code:"A22"}],
  };
  post.mockImplementation(async (_path,cmd) => {
    if(cmd.action === "local") return reply({});
    if(cmd.action === "status") return reply({return:true,exchange:true,void:true,reversalOptions:!legacy});
    if(cmd.action === "lookup") return reply({
      saleId:14, invoice:"INV-14", due:0, total:returnTotal, lines:[line], cashOnly:true, multiLine:true,
      ...(!legacy && {canVoid:true,refundMethods:["cash","original_tenders","store_credit","original_payment"],
        collectionMethods:["cash","card","bangla_qr"]}), ...overrides,
    });
    if(cmd.action === "previewExchange") return reply({returnTotal,replacementTotal:20,difference});
    const receipt = {saleId:14,invoice:"INV-14",action:cmd.action,key:cmd.key,shiftId:7,status:"completed"};
    if(cmd.action === "return") return reply({...receipt,cashOut:0,storeCredit:7.5});
    if(cmd.action === "exchange") return reply({...receipt,replacement:"INV-15",difference,
      ...(cmd.collectionMethod && cmd.collectionMethod!=="cash" && {collectionMethod:cmd.collectionMethod,externalIn:difference})});
    return reply({...receipt,cashOut:15});
  });
  const replacement = {variantId:9,quantity:1,uomConversionId:null};
  render(<TradeDialog blocked={false} finish={finish} basket={() => action === "Exchange"
    ? {customerId:null,total:20,items:[replacement]}
    : {customerId:null,total:0,items:[]}}/>);
  const click = async (name:string) => user.click(await screen.findByRole("button",{name}));
  await click("Payments & returns");
  await click(action);
  await user.type(screen.getByLabelText("Original invoice"),"INV-14");
  await click("Find sale");
  await screen.findByText(/INV-14 · Total/);
  const approve = async () => {
    await user.type(screen.getByLabelText("Reason"),"Checked");
    await user.type(screen.getByLabelText("Your manager PIN"),"654321");
  };
  return {user,finish,click,approve,replacement};
}

it("returns the selected loose serial to damaged stock with customer credit", async () => {
  const {user,click,approve} = await openReversal("Return items");
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  await user.click(screen.getByRole("checkbox",{name:"A22"}));
  await user.selectOptions(screen.getByLabelText("Reason category"),"damaged");
  expect((screen.getByLabelText("Stock disposition") as HTMLSelectElement).value).toBe("damaged");
  expect((screen.getByRole("option",{name:"Restock"}) as HTMLOptionElement).disabled).toBe(true);
  await user.selectOptions(screen.getByLabelText("Refund destination"),"store_credit");
  await approve();
  await click("Confirm return items");
  expect(await screen.findByText("Store credit issued 7.50")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action:"return",saleItemId:42,quantity:1,serialIds:[22],category:"damaged",disposition:"damaged",refundMethod:"store_credit",
  }));
});

it("requires a fresh preview and manager confirmation before recording external exchange money", async () => {
  const {user,click,approve,finish} = await openReversal("Exchange");
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  expect(screen.queryByLabelText("Your manager PIN")).toBeNull();
  await click("Preview exchange");
  expect(await screen.findByText("Collect 5.00")).toBeTruthy();
  const preview = post.mock.calls.find(([,cmd]) => cmd.action === "previewExchange")![1];
  for (const hidden of ["pin","key","reason","difference","reference"]) expect(preview).not.toHaveProperty(hidden);
  await approve();
  await user.selectOptions(screen.getByLabelText("Stock disposition"),"inspection");
  expect(screen.queryByText("Collect 5.00")).toBeNull();
  expect(screen.queryByRole("button",{name:"Confirm exchange"})).toBeNull();
  await click("Preview exchange");
  await user.selectOptions(await screen.findByLabelText("Collection method"),"card");
  expect((screen.getByLabelText("Your manager PIN") as HTMLInputElement).value).toBe("");
  await user.type(screen.getByLabelText("Payment reference"),"CARD-123");
  const confirm = screen.getByRole("button",{name:"Confirm exchange"});
  expect(confirm.hasAttribute("disabled") || confirm.getAttribute("aria-disabled") === "true").toBe(true);
  expect(finish).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox",{name:/I confirmed receipt/}));
  await user.type(screen.getByLabelText("Your manager PIN"),"654321");
  await click("Confirm exchange");
  expect(await screen.findByText("External card · 5.00")).toBeTruthy();
  expect(finish).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action:"exchange",difference:5,collectionMethod:"card",reference:"CARD-123",externalConfirmed:true,disposition:"inspection",
  }));
});

it("requires renewed confirmation after editing a Bangla QR reference", async () => {
  const {user,click,approve} = await openReversal("Exchange");
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  await click("Preview exchange");
  await user.selectOptions(await screen.findByLabelText("Collection method"),"bangla_qr");
  const input = screen.getByLabelText("Payment reference");
  await user.type(input,"QR-4");
  const confirm = screen.getByRole("checkbox",{name:/I confirmed receipt/}) as HTMLInputElement;
  await user.click(confirm);
  await user.type(input,"2");
  expect(confirm.checked).toBe(false);
  await user.click(confirm);
  await approve();
  await click("Confirm exchange");
  expect(await screen.findByText("External Bangla QR · 5.00")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action:"exchange",collectionMethod:"bangla_qr",reference:"QR-42",externalConfirmed:true,
  }));
});

it("does not settle a different replacement at the same price", async () => {
  const {user,click,approve,replacement,finish} = await openReversal("Exchange");
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  await click("Preview exchange");
  await screen.findByText("Collect 5.00");
  await approve();
  replacement.variantId = 10;
  await click("Confirm exchange");
  expect(await screen.findByText(/replacement basket changed/)).toBeTruthy();
  expect(screen.queryByLabelText("Your manager PIN")).toBeNull();
  expect(post.mock.calls.some(([,cmd]) => cmd.action === "exchange")).toBe(false);
  expect(finish).not.toHaveBeenCalled();
});

it("offers only eligible exchange refund methods for a negative difference", async () => {
  const {user,click,approve} = await openReversal("Exchange",{}, {difference:-4,returnTotal:24});
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  await click("Preview exchange");
  expect(await screen.findByText("Refund 4.00")).toBeTruthy();
  expect(screen.queryByRole("option",{name:"Store credit"})).toBeNull();
  await user.selectOptions(screen.getByLabelText("Refund destination"),"original_payment");
  await approve();
  await click("Confirm exchange");
  expect(post).toHaveBeenCalledWith("/auth/device/trade",expect.objectContaining({
    action:"exchange",difference:-4,refundMethod:"original_payment",
  }));
});

it("rejects inconsistent preview totals without allowing approval", async () => {
  const {user,click} = await openReversal("Exchange",{}, {difference:6});
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  await click("Preview exchange");
  expect(await screen.findByText(/refresh replacement prices/)).toBeTruthy();
  expect(screen.queryByLabelText("Your manager PIN")).toBeNull();
});

it.each(["delivery","allocation","tender"])("routes %s exceptions to web manager review", async review => {
  await openReversal("Return items",{review,fulfillmentStatus:"out_for_delivery",deliveryFee:4,lines:[]});
  expect(screen.getByRole("alert").textContent).toContain("web POS");
  if (review === "delivery") expect(screen.getByRole("alert").textContent).toContain("out for delivery · Fee 4.00");
  expect(screen.queryByLabelText("Your manager PIN")).toBeNull();
  expect(screen.queryByRole("button",{name:"Confirm return items"})).toBeNull();
});

it("blocks ineligible voids without asking for a PIN", async () => {
  await openReversal("Void sale",{canVoid:false});
  expect(screen.getByRole("alert").textContent).toContain("web POS");
  expect(screen.queryByLabelText("Your manager PIN")).toBeNull();
  expect(screen.queryByRole("button",{name:"Confirm void sale"})).toBeNull();
});

it("uses an unextended exchange request with a legacy server", async () => {
  const {user,click,approve} = await openReversal("Exchange",{}, {legacy:true});
  await user.selectOptions(screen.getByLabelText("Original line"),"42");
  await user.type(screen.getByLabelText(/Cash difference/),"5");
  await approve();
  await click("Confirm exchange");
  const write = post.mock.calls.find(([,cmd]) => cmd.action === "exchange")![1];
  expect(write.difference).toBe(5);
  for (const extra of ["category","disposition","refundMethod","collectionMethod"]) expect(write).not.toHaveProperty(extra);
});
