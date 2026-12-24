import {render,screen,fireEvent,cleanup,waitFor} from "@testing-library/react";
import {it,expect,vi,afterEach} from "vitest";
import {CaseIntake,Signoff,CaseReview} from "./WorkdayReview";
import api from "@/api/axios";
vi.mock("@/api/axios",()=>({default:{post:vi.fn()}}));
vi.mock("react-i18next",()=>({useTranslation:()=>({i18n:{language:"en"}})}));
afterEach(()=>{cleanup();vi.clearAllMocks();});

it("sends no payment and reuses the correction ID when the first response was lost",async()=>{
  vi.mocked(api.post).mockRejectedValueOnce(Error("timeout")).mockResolvedValueOnce({data:{}});
  render(<CaseIntake origin="receipt"/>);
  fireEvent.click(screen.getByText("Save request"));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByText("Save request"));
  await screen.findByText(/Request saved/);
  const calls=vi.mocked(api.post).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[0]![0]).toBe("/sync/cases");
  expect(calls[0]![1]).toEqual({origin:"receipt",id:expect.any(String),kind:"refund",reason:"customer_request"});
});

it("only offers postings with the right type and original and never calls a refund API",async()=>{
  const decide=vi.fn();
  const item={id:"case",origin:"receipt",kind:"refund",reason:"damaged",currency:"BDT",total:"100",
    outcome:null,activity:null,created_at:new Date().toISOString(),delivered:true,actor:null,store_invoice:"A",confirmed_invoice:"B"};
  const posting={event_id:"exact",kind:"refund",origin:"receipt",ref:15,state:"restock",amount:"30"};
  render(<CaseReview item={item} decide={decide} busy={false} canResolve bn={false} postings={[
    posting,{...posting,origin:"other",ref:16},{...posting,kind:"exchange",ref:17}]}/>);
  expect(screen.queryByText(/#16|#17/)).toBeNull();
  fireEvent.change(screen.getByLabelText("Decision"),{target:{value:"exact"}});
  fireEvent.click(screen.getByText("Record decision"));
  expect(decide).toHaveBeenCalledWith("/sync/cases/resolve",{id:"case",activity:"exact",outcome:"linked"},expect.any(String));
  expect(api.post).not.toHaveBeenCalled();
});

it("requires a queue check and explanation to sign a cash variance",async()=>{
  const decide=vi.fn();
  const shift={event_id:"closed",generation:1,session_id:3,register_id:4,expected:"10",counted:"9",variance:"-1",
    signed_by:null,explanation:null,delivered:true,sign_pending:false};
  const view=render(<Signoff shift={shift} bn={false} canSign busy={false} decide={decide}/>);
  fireEvent.click(screen.getByText("Sign off shift"));
  expect(decide).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByLabelText(/Variance explanation/),{target:{value:"Cash counted twice"}});
  fireEvent.click(screen.getByText("Sign off shift"));
  await waitFor(()=>expect(decide).toHaveBeenCalledWith("/sync/signoff",
    {close:"closed",browsersChecked:true,explanation:"Cash counted twice"},expect.any(String)));
  view.rerender(<Signoff shift={{...shift,signed_by:1}} bn={false} canSign busy={false} decide={decide}/>);
  expect(screen.queryByText("Sign off shift")).toBeNull();
});
