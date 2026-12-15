import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import api from "@/api/axios";
import {StoreWork} from "./StoreWork";
vi.mock("@/api/axios",()=>({default:{get:vi.fn(),post:vi.fn()}}));
const locale=vi.hoisted(()=>({language:"en"}));
vi.mock("react-i18next",()=>({useTranslation:()=>({i18n:locale})}));
const row={id:crypto.randomUUID(),target:8,kind:"collection",digest:"hash",terms:{amount:50,label:"D-8",currency:"BDT"},
  expires_at:new Date(Date.now()+3600000).toISOString()};
function open(store=true,job:object=row){
  vi.mocked(api.get).mockResolvedValue({data:{data:{store,rows:store?[job]:[]}}});
  render(<StoreWork store={store}/>);
  fireEvent.click(screen.getByText(locale.language==="bn"?"দোকানের নির্ধারিত কাজ":"Reserved store work"));
}
beforeEach(()=>{
  locale.language="en";
  vi.spyOn(window,"confirm").mockReturnValue(true);
  vi.mocked(api.post).mockImplementation(async(_url,body)=>({data:{data:{...body as object,replay:false}}}));
});
afterEach(()=>{cleanup();vi.clearAllMocks();vi.restoreAllMocks();});
const input=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}});
it("requires the exact amount and consent for a cash handover",async()=>{
  open();
  fireEvent.click(await screen.findByText("Verify work"));
  const pay=screen.getByText("Receive cash once");
  input("Confirm amount or quantity","49");
  expect(pay).toBeDisabled();
  input("Confirm amount or quantity","50.00");
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  fireEvent.click(pay);
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(pay);
  expect(await screen.findByText(/Complete the handover once/)).toHaveTextContent("Collect customer due");
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({id:row.id,digest:row.digest,action:"completed",amount:50}),expect.anything());
});
it("keeps a recorded work decision separate from retry",async()=>{
  open(true,{...row,action:"completed",needs_review:true});
  expect(await screen.findByText(/Do not repeat/)).toBeVisible();
  expect(screen.queryByText("Verify work")).toBeNull();
  fireEvent.click(screen.getByText("Retry upload only"));
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({action:"retry"}),expect.anything()));
});
it("never requests a repeat handover on a replayed receipt",async()=>{
  vi.mocked(api.post).mockImplementationOnce(async(_url,body)=>({data:{data:{...body as object,replay:true}}}));
  open();fireEvent.click(await screen.findByText("Verify work"));
  input("Confirm amount or quantity","50");fireEvent.click(screen.getByText("Receive cash once"));
  expect(await screen.findByText(/Do not repeat the handover/)).toBeVisible();
  expect(api.post).toHaveBeenCalledOnce();
});
it("allows release but refuses expired work",async()=>{
  open(true,{...row,expires_at:new Date(0).toISOString()});
  fireEvent.click(await screen.findByText("Verify work"));input("Confirm amount or quantity","50");
  expect(screen.getByText("Receive cash once")).toBeDisabled();
  fireEvent.click(screen.getByText("Release unused"));
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({action:"released"}),expect.anything());
});
it("rejects fractional stock work during setup",async()=>{
  open(false);
  await screen.findByText("Reserve for store");
  input("Work type","damage");input("Variant ID","8");input("Base units","1.5");
  expect(screen.getByText("Reserve for store")).toBeDisabled();
  input("Base units","2");fireEvent.click(screen.getByText("Reserve for store"));
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({target:8,kind:"damage",amount:2}),expect.anything());
});
it("shows Bangla inbound custody instructions",async()=>{
  locale.language="bn";open(true,{...row,kind:"transfer"});
  fireEvent.click(await screen.findByText("কাজ যাচাই"));
  expect(screen.getByText("পণ্য গুনে নিশ্চিত হওয়া পর্যন্ত আলাদা রাখুন")).toBeVisible();
});

const limit={...row,terms:{...row.terms,allowance:{balance:60,paymentAllowed:true,day:"2026-12-14"}}};
async function verify(kind:string){
  open(true,{...limit,kind,assigned:"4"});
  fireEvent.click(await screen.findByText("Verify work"));
}
const approve=()=>fireEvent.click(screen.getByLabelText(/I approve/));
it("submits the partial payment separately from the reserved ceiling",async()=>{
  await verify("collection");
  input("Actual cash","50.01");approve();
  const button=screen.getByText("Confirm once");
  expect(button).toBeDisabled();
  input("Actual cash","20.25");
  expect(button).toBeDisabled();
  approve();fireEvent.click(button);
  expect(await screen.findByText(/Recorded once/)).toHaveTextContent("20.25");
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({amount:50,
    instruction:{type:"collection",amount:20.25,approved:true}}),expect.anything());
});
it("prevents owner approval from carrying across changed expense details",async()=>{
  await verify("spend");
  input("Actual cash","10");input("Expense title","Local delivery");input("Payee","Courier");approve();
  const button=screen.getByText("Confirm once");
  expect(button).toBeEnabled();
  input("Payee","Rider");expect(button).toBeDisabled();
  approve();fireEvent.click(button);
  await screen.findByText(/Recorded once/);
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({
    instruction:expect.objectContaining({type:"spend",amount:10,payee:"Rider",title:"Local delivery"})}),expect.anything());
});
it("refuses an overage and binds shrinkage to the original assigned quantity",async()=>{
  await verify("count");
  input("Units counted","5");approve();expect(screen.getByText("Confirm once")).toBeDisabled();
  input("Units counted","3");input("Count reason","waste");approve();fireEvent.click(screen.getByText("Confirm once"));
  await screen.findByText(/Recorded once/);
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({
    instruction:{type:"count",expected:4,observed:3,reason:"waste",approved:true}}),expect.anything());
});
it("keeps a replayed supplier payment from prompting a handover",async()=>{
  vi.mocked(api.post).mockImplementationOnce(async(_url,body)=>({data:{data:{...body as object,replay:true}}}));
  await verify("supplier");input("Actual cash","10");approve();fireEvent.click(screen.getByText("Confirm once"));
  expect(await screen.findByText(/Stop. Check history/)).toBeVisible();
  expect(screen.queryByText(/Recorded once/)).toBeNull();
});
it("shows the recorded payment and the invoice remainder on a copy",async()=>{
  open(true,{...limit,action:"completed",instruction:{type:"collection",amount:22.5}});
  fireEvent.click(await screen.findByText("View record and print"));
  expect(screen.getByText(/Collection receipt/)).toHaveTextContent("Remaining on this invoice 37.50");
  expect(api.post).not.toHaveBeenCalled();
});

it("prevents paying for more units than received on a new order",async()=>{
  await verify("order");
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:[{id:9,tracking:"none",label:"Ginger"}]}});
  fireEvent.click(await screen.findByText(/Ginger/));
  input("Order units","3");input("Unit cost","10");input("Receive now","1");
  fireEvent.click(screen.getByText("Add line"));
  input("Actual cash","11");approve();expect(screen.getByText("Confirm once")).toBeDisabled();
  input("Actual cash","10");approve();fireEvent.click(screen.getByText("Confirm once"));
  await screen.findByText(/Recorded once/);
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({instruction:{
    type:"order",approved:true,amount:10,lines:[{variant:9,quantity:3,received:1,cost:10,tracking:"none"}]}}),expect.anything());
});
it("allocates by customer name and refuses a limit above the invoice balance",async()=>{
  open(false);await screen.findByText("Reserve for store");
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:[{id:92,balance:"35",label:"Hasan · Inv-01"}]}});
  fireEvent.click(screen.getByText("Allocate offline limits"));
  fireEvent.click(await screen.findByText(/Hasan/));
  input("Maximum amount","36");expect(screen.getByText("Allocate limit")).toBeDisabled();
  input("Maximum amount","35");fireEvent.click(screen.getByText("Allocate limit"));
  await screen.findByText(/Allocated. Verify/);
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({flexible:true,target:92,amount:35}),expect.anything());
});

it("explains conflicting browser stock and requires fresh approval",async()=>{
  vi.mocked(api.post).mockRejectedValueOnce({response:{status:409,data:{message:"Stock is reserved. Reconcile browser holds."}}});
  await verify("count");
  input("Units counted","3");input("Count reason","damage");approve();
  fireEvent.click(screen.getByText("Confirm once"));
  expect(await screen.findByText(/Stock is reserved/)).toBeVisible();
  expect(screen.getByText("Confirm once")).toBeDisabled();
  expect(screen.queryByText(/Recorded once/)).toBeNull();
});
it("submits a transfer draft without asking the owner to ship or pay",async()=>{
  await verify("dispatch");
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:[{id:19,tracking:"none",label:"Soap"}]}});
  fireEvent.click(await screen.findByText(/Soap/));
  input("Units requested","2");approve();
  fireEvent.click(screen.getByText("Confirm once"));
  expect(await screen.findByText(/Recorded once/)).toHaveTextContent("Do not ship");
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({
    instruction:{type:"dispatch",approved:true,variant:19,quantity:2}}),expect.anything());
});

const employee={...limit,terms:{...limit.terms,team:{employee:8,each:25,daily:60,threshold:15,repeat:true,renewDays:1,rule:"r"}}};
it("caps employee amounts and never instructs a cash handover for pending approval",async()=>{
  vi.mocked(api.post).mockImplementationOnce(async(_url,body)=>({data:{data:{...body as object,action:"pending",replay:false}}}));
  open(true,employee);
  fireEvent.click(await screen.findByText("Verify work"));
  input("Actual cash","30");fireEvent.click(screen.getByLabelText("I verified these details"));
  expect(screen.getByText("Request approval")).toBeDisabled();
  input("Actual cash","15");fireEvent.click(screen.getByLabelText("I verified these details"));
  fireEvent.click(screen.getByText("Request approval"));
  expect(await screen.findByText(/Do not exchange cash or goods/)).toBeVisible();
  expect(screen.queryByText(/Recorded once/)).toBeNull();
});
it("submits the manager decision without finalizing the cashier's payment",async()=>{
  open(true,employee);
  await screen.findByText("Verify work");
  const event=crypto.randomUUID();
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{reviews:[{event,mine:false,name:"Cashier",instruction:{amount:22},
    currency:"BDT",kind:"collection",target:8,work_id:row.id,expires_at:row.expires_at}]}}});
  fireEvent.click(screen.getByText("Staff approvals"));
  fireEvent.click(await screen.findByText("Approve once"));
  expect(await screen.findByText("Decision recorded.")).toBeVisible();
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith("/sales/store-team",{id:event,action:"approve",confirm:true},expect.anything());
});
it("finishes only the approved event and exact amounts at the original counter",async()=>{
  open(true,employee);
  await screen.findByText("Verify work");
  const event=crypto.randomUUID(),instruction={amount:20,approved:true,type:"collection"};
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{reviews:[{event,mine:true,accepted:true,instruction,
    currency:"BDT",kind:"collection",target:8,work_id:row.id,expires_at:row.expires_at}]}}});
  fireEvent.click(screen.getByText("Staff approvals"));
  fireEvent.click(await screen.findByText("Finalize approved work"));
  expect(await screen.findByText(/Verify the handover/)).toBeVisible();
  expect(api.post).toHaveBeenCalledWith("/sales/store-work",expect.objectContaining({event,id:row.id,instruction}),expect.anything());
});
it("requires a matching recount and another reviewer for positive stock",async()=>{
  open(true,{...employee,kind:"count",assigned:"2",terms:{...employee.terms,allowance:{...limit.terms.allowance,unitCost:10,tracking:"none"}}});
  fireEvent.click(await screen.findByText("Verify work"));
  input("Units counted","4");input("Count reason","found");input("Recount units","3");
  fireEvent.click(screen.getByLabelText("I verified these details"));
  expect(screen.getByText("Request approval")).toBeDisabled();
  input("Recount units","4");fireEvent.click(screen.getByLabelText("I verified these details"));
  expect(screen.getByText("Request approval")).toBeEnabled();
});
it("distinguishes approved multi-line outbound shipments from draft requests",async()=>{
  open(true,{...row,kind:"transfer",terms:{...row.terms,amount:3,manifest:{direction:"out",lines:[{variant:4,quantity:1},{variant:7,quantity:2}]}}});
  fireEvent.click(await screen.findByText("Verify work"));
  expect(screen.getByText("#4 × 1")).toBeVisible();
  expect(screen.getByText("#7 × 2")).toBeVisible();
  input("Confirm amount or quantity","2");expect(screen.getByText("Record approved dispatch")).toBeDisabled();
  input("Confirm amount or quantity","3");expect(screen.getByText("Record approved dispatch")).toBeEnabled();
});

it("keeps the branch ceiling above all outstanding cash allocations",async()=>{
  open(false);
  await screen.findByText("Manage employee limits");
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{budget:{ceiling:"500",reserved:"35.50"}}}});
  fireEvent.click(screen.getByText("Manage employee limits"));
  const save=await screen.findByText("Save ceiling");
  input("New ceiling","35.49");expect(save).toBeDisabled();
  input("New ceiling","35.50");fireEvent.click(save);
  expect(await screen.findByText("Limit saved.")).toBeVisible();
  expect(api.post).toHaveBeenCalledWith("/sales/store-team",{action:"budget",ceiling:35.5,confirm:true},expect.anything());
});
it("shows an operator's invoice movements with the remaining balance and upload status",async()=>{
  open(true,employee);
  await screen.findByText("Verify work");
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:[
    {event:"payment-1",amount:"7",opening:"17.75",confirmed_at:row.expires_at,recorded_at:row.expires_at},
    {event:"payment-2",amount:"5",opening:"10.75",confirmed_at:null,recorded_at:row.expires_at}
  ]}});
  fireEvent.click(screen.getByText("Invoice payment history"));
  expect(await screen.findByText(/Remaining 10.75.*Confirmed/)).toBeVisible();
  expect(screen.getByText(/Remaining 5.75.*Pending/)).toBeVisible();
  expect(api.get).toHaveBeenCalledWith("/sales/store-work",{params:{statement:row.id},timeout:8000});
});
it("separates the order commitment from cash and displays batch dates for review",async()=>{
  open(true,employee);
  await screen.findByText("Verify work");
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{reviews:[{event:crypto.randomUUID(),mine:false,
    instruction:{type:"order",amount:10,lines:[{variant:3,cost:10.25,received:1,quantity:4,batch:"B44",expiry:"2029-06-17"}]},
    currency:"BDT",kind:"order",target:12,expires_at:row.expires_at}]}}});
  fireEvent.click(screen.getByText("Staff approvals"));
  expect(await screen.findByText(/Order total 41.00 BDT.*Cash payment 10 BDT/)).toBeVisible();
  expect(screen.getByText(/B44.*Expiry 2029-06-17/)).toBeVisible();
  expect(api.post).not.toHaveBeenCalled();
});
