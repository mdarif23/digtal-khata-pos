import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import api from "@/api/axios";
import {CashReturns} from "./CashReturns";

vi.mock("@/api/axios",()=>({default:{get:vi.fn(),post:vi.fn()}}));
const locale=vi.hoisted(()=>({language:"en"}));
vi.mock("react-i18next",()=>({useTranslation:()=>({i18n:locale})}));
const hold={origin:"01925a15-e526-7256-8351-f423bd077e18",counter_id:1,shift_id:3,amount:"80.00",
  store_invoice:"LAN-1",currency:"BDT",valid_until:new Date(Date.now()+7200000).toISOString()};
const grant={valid_until:hold.valid_until,currency:"BDT",remaining:"80"};
beforeEach(()=>{
  locale.language="en";
  vi.spyOn(window,"confirm").mockReturnValue(true);
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:true,grant,holds:[hold]}}});
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.clearAllMocks();});
function open(store=true,terminal=1){
  render(<CashReturns store={store} terminal={terminal}/>);
  fireEvent.click(screen.getByText(locale.language==="en"?"Store cash returns":"দোকানে নগদ ফেরত"));
}
const change=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}});
it("requires the original counter, exact total, reason, and explicit confirmation",async()=>{
  open();
  fireEvent.click(await screen.findByText("Review receipt"));
  const button=screen.getByText("Record cash return");
  change("Full amount","79.99");
  expect(button).toBeDisabled();
  change("Full amount","80");
  expect(button).toBeDisabled();
  change("Reason","damaged");
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  fireEvent.click(button);
  expect(api.post).not.toHaveBeenCalled();
  vi.mocked(api.post).mockImplementation(async (_url,body)=>({data:{data:{...body as object,refund:2,replay:false}}}));
  fireEvent.click(button);
  expect(await screen.findByText(/Pay once/)).toHaveTextContent("LAN-1");
  expect(api.post).toHaveBeenCalledWith("/sales/cash-return",expect.objectContaining({amount:80,origin:hold.origin,
    confirm:true,event:expect.any(String),reason:"damaged"}),expect.anything());
  expect(api.post).toHaveBeenCalledTimes(1);
});
it("shows a recovery warning on lost response without automatic retry",async()=>{
  open();
  fireEvent.click(await screen.findByText("Review receipt"));
  change("Full amount","80.00");change("Reason","wrong_item");
  vi.mocked(api.post).mockRejectedValueOnce(Error("timeout"));
  fireEvent.click(screen.getByText("Record cash return"));
  expect(await screen.findByText(/Do not pay twice/)).toBeVisible();
  expect(api.post).toHaveBeenCalledTimes(1);
});
it("allows release without a cash refund and blocks over-limit payouts",async()=>{
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:true,grant:{...grant,remaining:"79"},holds:[hold]}}});
  open();
  fireEvent.click(await screen.findByText("Review receipt"));
  change("Full amount","80");change("Reason","customer_request");
  expect(screen.getByText("Record cash return")).toBeDisabled();
  fireEvent.click(screen.getByText("Release without payout"));
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/sales/cash-release",expect.objectContaining({reason:"released"}),expect.anything()));
});
it("does not offer a payout on a different station in Bangla",async()=>{
  locale.language="bn";open(true,2);
  expect(await screen.findByText("মূল কাউন্টারে সংরক্ষিত")).toBeVisible();
  expect(screen.queryByText("রসিদ দেখুন")).toBeNull();
});
it("retries only delivery for an already recorded return",async()=>{
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:true,grant,holds:[{...hold,reason:"damaged",refund_id:2,needs_review:true}]}}});
  open();
  expect(await screen.findByText(/Do not pay again/)).toBeVisible();
  fireEvent.click(screen.getByText("Retry delivery only"));
  expect(api.post).toHaveBeenCalledWith("/sales/cash-retry",{origin:hold.origin},expect.anything());
  expect(screen.queryByText("Review receipt")).toBeNull();
});
it("grants on cloud only after validating the limit",async()=>{
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:false,grant:null,holds:[]}}});
  open(false);
  const button=await screen.findByText("Set 8-hour limit");
  for(const amt of ["-1","50001","1.001","0"]){change("Cash limit",amt);expect(button).toBeDisabled();}
  change("Cash limit","100.50");
  fireEvent.click(button);
  expect(api.post).toHaveBeenCalledWith("/sales/cash-authority",expect.objectContaining({ceiling:100.5,confirm:true}),expect.anything());
});

it("routes a void separately and requires the original amount",async()=>{
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:true,grant:{...grant,corrections:true},holds:[hold]}}});
  vi.mocked(api.post).mockImplementation(async (_url,body)=>({data:{data:{...body as object,voidSale:8,replay:false}}}));
  open();fireEvent.click(await screen.findByText("Review receipt"));
  change("Operation","void");change("Reason","void_error");change("Full amount","40");
  expect(screen.getByText(/If cash was never received/)).toBeVisible();
  expect(screen.getByText("Void sale")).toBeDisabled();
  change("Full amount","80");fireEvent.click(screen.getByText("Void sale"));
  expect(await screen.findByText(/Void recorded/)).toBeVisible();
  expect(api.post).toHaveBeenCalledWith("/sales/cash-void",expect.objectContaining({amount:80,reason:"void_error"}),expect.anything());
});
it("calculates a proportional partial payout and sends the immutable line number",async()=>{
  const receipt={...hold,lines:[{variant:4,total:72,quantity:4}]};
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:true,grant:{...grant,corrections:true},holds:[receipt]}}});
  open();fireEvent.click(await screen.findByText("Review receipt"));
  change("Operation","partial");change("Reason","damaged");change("Units to return","2");change("Full amount","36");
  expect(screen.getByText("Record cash return")).toBeDisabled();
  change("Full amount","40");fireEvent.click(screen.getByText("Record cash return"));
  expect(api.post).toHaveBeenCalledWith("/sales/cash-return",expect.objectContaining({amount:40,detail:{line:1,quantity:2}}),expect.anything());
});
it("links an equal separately paid replacement only on the same shift",async()=>{
  const receipt={...hold,origin:crypto.randomUUID(),store_invoice:"LAN-2"};
  vi.mocked(api.get).mockResolvedValue({data:{data:{store:true,grant:{...grant,corrections:true},holds:[hold,receipt]}}});
  open();fireEvent.click((await screen.findAllByText("Review receipt"))[0]!);
  change("Operation","exchange");change("Reason","wrong_item");change("Full amount","80");
  expect(screen.getByText("Record cash return")).toBeDisabled();
  change("Paid replacement",receipt.origin);fireEvent.click(screen.getByText("Record cash return"));
  expect(api.post).toHaveBeenCalledWith("/sales/cash-return",expect.objectContaining({replacement:receipt.origin}),expect.anything());
});
