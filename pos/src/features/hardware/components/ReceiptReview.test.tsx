import { render,screen,fireEvent } from "@testing-library/react";
import { expect,it,vi } from "vitest";
import { ReceiptReview } from "./ReceiptReview";
const {get,post,print}=vi.hoisted(()=>({get:vi.fn(),post:vi.fn(),print:vi.fn()}));
vi.mock("@/api/axios",()=>({default:{get,post},onStoreServer:()=>false}));
vi.mock("@/hooks/usePermissions",()=>({usePermissions:()=>({hasPermission:()=>true})}));
vi.mock("@/features/pos/hooks/usePrintReceipt",()=>({usePrintReceipt:()=>({printReceipt:print})}));
it("looks up a provisional receipt and prints a marked copy using read requests only",async()=>{
  get.mockResolvedValueOnce({data:{data:[{sale_id:10,origin_uuid:"original",provisional:"OFF-17",
    store_invoice:"LAN-9",confirmed_invoice:"CLOUD-18",delivery_state:"confirmed",currency:"BDT",
    total:50,original_due:0,current_due:0,change:10,reviews:0,status:"completed"}]}})
    .mockResolvedValueOnce({data:{saleId:10,invoiceNumber:"CLOUD-18"}});
  render(<ReceiptReview/>);
  fireEvent.change(screen.getByLabelText("Original reference"),{target:{value:"OFF-17"}});
  fireEvent.click(screen.getByText("Find receipt"));
  fireEvent.click(await screen.findByText("Print copy"));
  await vi.waitFor(()=>expect(print).toHaveBeenCalledWith(expect.objectContaining({invoiceNumber:"LAN-9"}),{reprint:true}));
  expect(get.mock.calls.map(call=>call[0])).toEqual(["/sales/receipts/lookup","/sales/10/receipt"]);
});
it("links a posted correction using the same key after a lost response",async()=>{
  get.mockResolvedValueOnce({data:{data:[{sale_id:11,origin_uuid:"original",store_invoice:"LAN-10",
    delivery_state:"confirmed",currency:"BDT",total:100,original_due:50,current_due:0,change:0,reviews:0,status:"completed"}]}});
  post.mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce({data:{data:{id:1}}});
  render(<ReceiptReview/>);
  fireEvent.change(screen.getByLabelText("Original reference"),{target:{value:"LAN-10"}});
  fireEvent.click(screen.getByText("Find receipt"));
  fireEvent.click(await screen.findByText("Add a review or link a correction"));
  fireEvent.change(screen.getByLabelText("Review type"),{target:{value:"collection"}});
  fireEvent.change(screen.getByLabelText("Payment ID"),{target:{value:"22"}});
  fireEvent.change(screen.getByLabelText("Reason for review"),{target:{value:"Checked at close"}});
  fireEvent.click(screen.getByText("Save review"));
  await screen.findByText(/Could not confirm/);
  fireEvent.click(screen.getByText("Save review"));
  await screen.findByText(/Review saved/);
  expect(post.mock.calls[0]).toEqual(["/sales/receipts/reviews",expect.objectContaining({
    origin:"original",id:22,type:"collection",reason:"Checked at close",requestId:expect.any(String)})]);
  expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
});
it("keeps disputed totals visible alongside payment differences",async()=>{
  get.mockResolvedValueOnce({data:{data:{day:"2026-12-14",groups:[{
    receipts:1,delivery_state:"disputed",currency:"BDT",total:100,tax:5,discounts:0,charges:0,delivery:0,due:0,
    cash_received:125,change:25,outstanding:0,difference:0,tenders:{cash:100},stock:{7:-1},cancelled:0,refunded:0,
  }]}}});
  render(<ReceiptReview/>);
  fireEvent.click(screen.getByText("Check daily totals"));
  expect(await screen.findByText(/disputed.*100.00/)).toBeInTheDocument();
  expect(screen.getByText(/Payment difference 0.00/)).toBeInTheDocument();
});
