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
