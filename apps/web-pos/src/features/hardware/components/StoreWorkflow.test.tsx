import {cleanup,render,screen} from "@testing-library/react";
import {afterEach,expect,it,vi} from "vitest";
import {StoreWorkflow} from "./StoreWorkflow";
const state=vi.hoisted(()=>({store:false}));
vi.mock("@/api/axios",()=>({onStoreServer:()=>state.store}));
vi.mock("@/hooks/usePermissions",()=>({usePermissions:()=>({version:1})}));
vi.mock("react-i18next",()=>({useTranslation:()=>({i18n:{language:"en"}})}));
vi.mock("./StoreWork",()=>({StoreWork:({area}:{area:string})=><p>{area}</p>}));
afterEach(cleanup);
it("preserves the original connected screens",()=>{
  state.store=false;
  render(<StoreWorkflow area="dues">Original dues</StoreWorkflow>);
  expect(screen.getByText("Original dues")).toBeVisible();
  expect(screen.queryByText("collection,supplier")).toBeNull();
});
it.each([["dues","collection,supplier"],["expenses","spend,expense"],["purchasing","order,purchase"],
  ["inventory","count,damage"],["transfers","dispatch,transfer"],["bills","supplier"]] as const)(
  "opens assigned store work on %s without calling unavailable cloud screens",async(area,filter)=>{
    state.store=true;
    render(<StoreWorkflow area={area}>Cloud workflow</StoreWorkflow>);
    expect(await screen.findByText(filter)).toBeVisible();
    expect(screen.queryByText("Cloud workflow")).toBeNull();
  });
it.each(["register","customers"] as const)("preserves existing store operations for %s",async area=>{
  state.store=true;
  render(<StoreWorkflow area={area}>Existing workflow</StoreWorkflow>);
  expect(await screen.findByText("Existing workflow")).toBeVisible();
  expect(await screen.findByText(area==="register"?"all":"collection")).toBeVisible();
});
