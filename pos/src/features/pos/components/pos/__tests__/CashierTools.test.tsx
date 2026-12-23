import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { ProductHeader } from "../ProductHeader";
import { CustomerInputAndSearch } from "../CartHeader";
import { useForm } from "react-hook-form";
import type { CartSchemaType } from "../../../schemas/cart.schema";
import { PosHotkeyManager } from "../../../hotkeys/PosHotkeyManager";
import { useHotkeyAction } from "../../../hotkeys/hotkeyBus";
import { saveSpeedKeysApi } from "../../../speedKeys/speedKeys.api";

const {post,put}=vi.hoisted(()=>({post:vi.fn(),put:vi.fn()}));
vi.mock("@/api/axios",()=>({default:{post,put}}));
vi.mock("@/features/Contacts/components/customers/CustomerDialog",()=>({CustomerDialog:vi.fn()}));
vi.mock("@/features/customers/hooks/useCustomers",()=>({useCustomersQuery:()=>({data:[]})}));

afterEach(()=>{
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const hold=vi.fn(),retrieve=vi.fn(),discount=vi.fn();
function Tools({canDiscount=false}:{canDiscount?:boolean}){
  useHotkeyAction("discount",discount);
  useHotkeyAction("hold-sale",hold);
  useHotkeyAction("retrieve-held",retrieve);
  return <MemoryRouter>
    <PosHotkeyManager canDiscount={canDiscount}/>
    <ProductHeader searchProducts="rice" setSearchProducts={vi.fn()} onScan={vi.fn()}/>
  </MemoryRouter>;
}

it("selects the entire search term with F8 and protects dialog focus",()=>{
  vi.stubGlobal("ezposDesktop",{baskets:true});
  const {rerender}=render(<Tools/>);
  const search=screen.getByRole<HTMLInputElement>("searchbox",{name:/Search products/});
  fireEvent.keyDown(window,{key:"F1"});
  expect(document.activeElement).toBe(search);
  search.setSelectionRange(2,2);
  fireEvent.keyDown(search,{key:"F8"});
  expect([search.selectionStart,search.selectionEnd]).toEqual([0,4]);
  fireEvent.keyDown(search,{key:"F2"});
  fireEvent.keyDown(search,{key:"F3"});
  fireEvent.keyDown(search,{key:"F2",repeat:true});
  fireEvent.keyDown(search,{key:"F3",ctrlKey:true});
  rerender(<><Tools/><div role="dialog"><input aria-label="PIN"/></div></>);
  const pin=screen.getByLabelText("PIN");
  pin.focus();
  fireEvent.keyDown(pin,{key:"F8"});
  fireEvent.keyDown(pin,{key:"k",ctrlKey:true});
  fireEvent.keyDown(window,{key:"F3"});
  expect(document.activeElement).toBe(pin);
  expect(hold).toHaveBeenCalledTimes(1);
  expect(retrieve).toHaveBeenCalledTimes(1);
});

it.each([
  [true,false,false],
  [false,true,false],
  [true,true,true],
])("matches F4 dispatch and help to pricing=%s and permission=%s",async(pricing,canDiscount,allowed)=>{
  vi.stubGlobal("ezposDesktop",{pricing});
  render(<Tools canDiscount={canDiscount}/>);
  fireEvent.keyDown(window,{key:"F4"});
  expect(discount).toHaveBeenCalledTimes(allowed?1:0);
  fireEvent.keyDown(window,{key:"?"});
  await screen.findByRole("dialog");
  expect(screen.queryByText("F4")!==null).toBe(allowed);
});

it("focuses the actual customer combobox on F5",()=>{
  function Cart(){
    const form=useForm<CartSchemaType>();
    return <><Tools/><CustomerInputAndSearch form={form}/></>;
  }
  render(<Cart/>);
  fireEvent.keyDown(window,{key:"F5"});
  expect(document.activeElement).toBe(screen.getByPlaceholderText("Select a customer"));
});

it("allows web F2/F3 alongside inactive dialogs and blocks an active modal",()=>{
  const {rerender}=render(<><Tools/><button>Product</button>
    <div role="dialog" hidden aria-modal="true"/>
    <div role="dialog" data-closed="" aria-modal="true"/>
    <div role="dialog" data-slot="popover-content"/>
  </>);
  const product=screen.getByText("Product");
  fireEvent.keyDown(product,{key:"F2"});
  fireEvent.keyDown(product,{key:"F3"});
  expect(hold).toHaveBeenCalledTimes(1);
  expect(retrieve).toHaveBeenCalledTimes(1);
  rerender(<><Tools/><button>Product</button>
    <div role="dialog" data-slot="dialog-content" data-open=""/>
  </>);
  fireEvent.keyDown(window,{key:"F2"});
  expect(hold).toHaveBeenCalledTimes(1);
});

it("preserves browser F4 behavior",()=>{
  render(<Tools/>);
  fireEvent.keyDown(window,{key:"F4"});
  expect(discount).toHaveBeenCalledTimes(1);
});

it("does not dispatch unavailable native basket actions",()=>{
  vi.stubGlobal("ezposDesktop",{baskets:false});
  render(<Tools/>);
  fireEvent.keyDown(window,{key:"F2"});
  fireEvent.keyDown(window,{key:"F3"});
  expect(hold).not.toHaveBeenCalled();
  expect(retrieve).not.toHaveBeenCalled();
});

it("uses the device command for Windows and the personal layout API on web",async()=>{
  const tiles=[{variantId:22,label:"Rice",color:"blue",sortOrder:0}];
  const result={data:{data:tiles}};
  put.mockResolvedValue(result);
  post.mockResolvedValue(result);
  expect(await saveSpeedKeysApi(tiles)).toEqual(tiles);
  expect(put).toHaveBeenCalledWith("/speed-keys",{scopeType:"user",tiles});
  vi.stubGlobal("ezposDesktop",{advanced:true});
  expect(await saveSpeedKeysApi(tiles)).toEqual(tiles);
  expect(post).toHaveBeenCalledWith("/auth/device/register/lookup",{action:"saveQuick",tiles});
  expect(put).toHaveBeenCalledTimes(1);
});
