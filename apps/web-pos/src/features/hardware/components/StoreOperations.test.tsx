import {fireEvent,render,screen,waitFor,cleanup} from "@testing-library/react";
import {afterEach,beforeEach,it,expect,vi} from "vitest";
import api from "@/api/axios";
import {StoreOperations} from "./StoreOperations";
import {LocalSyncStatus} from "./LocalSyncStatus";
const role=vi.hoisted(()=>({manager:true,language:"en"}));
vi.mock("@/api/axios",()=>({default:{get:vi.fn(),post:vi.fn()},onStoreServer:()=>true}));
vi.mock("@/hooks/usePermissions",()=>({usePermissions:()=>({hasPermission:()=>role.manager})}));
vi.mock("react-i18next",()=>({useTranslation:()=>({i18n:{language:role.language}})}));
vi.mock("@/features/pos/public/counter-status", async original => ({
  ...await original<typeof import("@/features/pos/public/counter-status")>(),
  useCounterStatus: (selector: (v: object) => unknown) =>
    selector({ connection: null, checkedAt: null, checkingFailed: true, pendingCount: 2, failedCount: 1 }),
}));
beforeEach(()=>{
  role.manager=true;role.language="en";
  vi.mocked(api.get).mockImplementation(async path=>({data:{data:path.endsWith("/approvals")?
    [{request_id:"id",name:"Main",terminal_id:12,requester_id:5,reason:"Check float",expires_at:new Date().toISOString()}]:
    {receipts:[{event_id:"event",origin_uuid:"original",store_invoice:"L-1",reason:"needs_review",total:"10",currency:"BDT"}],
    shifts:[],activity:[{event_id:"cloud",kind:"refund",ref:42,origin:"origin",store_invoice:"L-2",confirmed_invoice:"C-2"}]}}}));
  vi.mocked(api.post).mockResolvedValue({data:{}});
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.clearAllMocks();});
it("shows a stock hold and separates pending sales from all uploads",async()=>{
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{
    lanMode:true,agentEnabled:true,pendingCount:1,streams:[
      {stream:"cash",pending:2,oldestAgeSeconds:240,queueReason:"Waiting for cloud confirmation."},
    ],
    delivery:{mode:"events",oldestAgeSeconds:3720,queueReason:"Manager review required.",review:1,waiting:0,outstanding:2,customers:1,stockDeferred:true},
  }}});
  render(<LocalSyncStatus/>);
  expect(await screen.findByText("Pending: 1")).toBeInTheDocument();
  expect(screen.getByText(/2 uploads outstanding/)).toBeInTheDocument();
  expect(screen.getByText("Oldest upload waiting 1 h 2 min")).toBeInTheDocument();
  expect(screen.getByText("2 pending · oldest 4 min")).toBeInTheDocument();
  expect(screen.getByText("Waiting for cloud confirmation.")).toBeInTheDocument();
  expect(screen.getByText("Manager review required.")).toBeInTheDocument();
  expect(screen.getByText(/Stock refresh is on hold/)).toBeInTheDocument();
});
it("shows original and cloud reference, requires consent and requeues only the original event",async()=>{
  const ask=vi.spyOn(window,"confirm").mockReturnValueOnce(false).mockReturnValue(true);
  render(<StoreOperations terminal={undefined} location="1"/>);
  expect(await screen.findByText(/C-2/)).toHaveTextContent("L-2");
  fireEvent.click(screen.getByText("Retry original upload"));
  expect(ask).toHaveBeenCalledOnce();
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Retry original upload"));
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/sync/review",expect.objectContaining({event:"event",action:"retry"}),expect.anything()));
  expect(api.post).toHaveBeenCalledOnce();
});
it("approves only the selected request without creating a command",async()=>{
  vi.spyOn(window,"confirm").mockReturnValue(true);
  render(<StoreOperations terminal={undefined} location="1"/>);
  fireEvent.click(await screen.findByText("Approve"));
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/hardware/commands/approve",{requestId:"id"},expect.anything()));
  expect(api.post).toHaveBeenCalledOnce();
});
it("keeps a failed check visible in Bangla and hides privileged operations",()=>{
  role.manager=false;role.language="bn";
  render(<StoreOperations terminal={undefined} location="1"/>);
  expect(screen.getByText("সংযোগ যাচাই করুন")).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
  expect(api.post).not.toHaveBeenCalled();
});

it("shows manager-only pending values and warns when verification is missing",async()=>{
  vi.mocked(api.get).mockImplementation(async path=>({data:{data:path.endsWith("/approvals")?[]:{
    receipts:[],shifts:[],activity:[],health:{currency:"BDT",sales:"14.50",movements:"3.50",payouts:"1",unresolved:1}
  }}}));
  render(<StoreOperations terminal={undefined} location="1"/>);
  expect(await screen.findByText(/Sales 14.50.*Cash movements 3.50/)).toBeVisible();
  expect(screen.getByText(/Verify connection/)).toBeVisible();
  expect(screen.getByText(/verify a fresh backup/)).toBeVisible();
  expect(screen.queryByText(/No open sync issues/)).toBeNull();
});
