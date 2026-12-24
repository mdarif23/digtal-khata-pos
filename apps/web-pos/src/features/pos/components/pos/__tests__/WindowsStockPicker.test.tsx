import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WindowsStockPicker } from "../WindowsStockPicker";

const {post}=vi.hoisted(()=>({post:vi.fn()}));
vi.mock("@/api/axios",()=>({default:{post}}));
afterEach(()=>{
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("displays the expiry warning and passes verified batch evidence from the installed lookup",async()=>{
  vi.stubGlobal("ezposDesktop",{tracking:true});
  const batchScan="de33488e-aa63-431d-bb9d-9dc35a78dd33";
  const label="EZB:45:"+batchScan;
  const row={id:45,batchId:45,batch:"LABEL-45",code:"LABEL-45",available:6,expiry:"2030-10-11",expiringSoon:true,batchScan};
  post.mockImplementation(async (_path,cmd)=>({data:{data:{items:cmd.q===label?[row]:[],more:false}}}));
  const apply=vi.fn();
  const close=vi.fn();
  render(<WindowsStockPicker kind="batch" variantId={12} selected={null} apply={apply} close={close}/>);
  await screen.findByText("No eligible stock found.");
  const input=screen.getByLabelText("Stock number");
  fireEvent.change(input,{target:{value:label}});
  fireEvent.keyDown(input,{key:"Enter"});
  const lot=await screen.findByRole("button",{name:/LABEL-45.*Expires soon.*Label verified/});
  expect(post).toHaveBeenLastCalledWith("/auth/device/register/lookup",
    {action:"stock",kind:"batch",variantId:12,q:label,after:0},expect.anything());
  expect(apply).not.toHaveBeenCalled();
  fireEvent.click(lot);
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({
    id:45,batchNumber:"LABEL-45",quantityRemaining:6,expiryStatus:"expiring_soon",batchScan,
  }));
  expect(close).toHaveBeenCalledOnce();
});

it("does not search batches without the tracking permission",()=>{
  vi.stubGlobal("ezposDesktop",{tracking:false});
  render(<WindowsStockPicker kind="batch" variantId={12} selected={null} apply={vi.fn()} close={vi.fn()}/>);
  expect(screen.getByText(/requires register and inventory access/)).toBeTruthy();
  expect(screen.queryByLabelText("Stock number")).toBeNull();
  expect(post).not.toHaveBeenCalled();
});
