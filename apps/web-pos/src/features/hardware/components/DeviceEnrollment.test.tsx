import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import api, { publicApi } from "@/api/axios";
import { DeviceEnrollment } from "./DeviceEnrollment";
import { StoreAccess } from "./StoreAccess";

vi.mock("@/api/axios", () => ({
  default: {get:vi.fn(),post:vi.fn()},
  publicApi: {get:vi.fn(),post:vi.fn()},
  getBoundTerminalId: () => null,
}));

beforeEach(() => vi.resetAllMocks());

it("keeps sign-in unavailable when the store needs recovery", async () => {
  vi.mocked(publicApi.get).mockResolvedValueOnce({data:{profile:"store",ready:false}});
  render(<StoreAccess/>);
  expect(await screen.findByRole("alert")).toHaveTextContent("unavailable");
  expect(screen.queryByLabelText(/password/i)).toBeNull();
  expect(publicApi.post).not.toHaveBeenCalled();
});

it("requests a local staff grant before login and leaves a failed setup on screen", async () => {
  vi.mocked(publicApi.get).mockResolvedValueOnce({data:{profile:"store",ready:true,businessId:5,locationId:6}});
  vi.mocked(publicApi.post).mockRejectedValueOnce(new Error("expired"));
  const user = userEvent.setup();
  render(<StoreAccess/>);
  await user.click(await screen.findByRole("button",{name:/Set up or renew/}));
  const input = {email:"staff@example.test",password:"store-test-password",code:"ABCD1234ABCD1234ABCD"};
  fireEvent.change(screen.getByLabelText(/Work email/),{target:{value:input.email}});
  fireEvent.change(screen.getByLabelText(/Staff code/),{target:{value:input.code}});
  fireEvent.change(screen.getByLabelText(/New store password/),{target:{value:input.password}});
  await user.click(screen.getByRole("button",{name:/Activate and sign in/}));
  expect(await screen.findByRole("alert")).toHaveTextContent(/new code/);
  expect(publicApi.post).toHaveBeenCalledWith("/devices/staff", input);
  expect(publicApi.post).toHaveBeenCalledTimes(1);
});

it("requires isolation confirmation before requesting a replacement and hides a displayed code", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{profile:"cloud",enrollmentEnabled:true,businessId:1,
    locationId:2,server:{status:"inactive",generation:3,id:4}}}});
  vi.mocked(api.post).mockResolvedValueOnce({data:{data:{kind:"replace",businessId:1,locationId:2,
    code:"ABCD1234ABCD1234ABCD",expiresAt:new Date(Date.now()+60000).toISOString()}}});
  render(<DeviceEnrollment terminals={[]} branch="Main"/>);
  const issue = await screen.findByRole("button",{name:/Issue replacement code/});
  expect(issue).toBeDisabled();
  await user.click(screen.getByRole("checkbox"));
  await user.click(issue);
  await waitFor(() => expect(api.post).toHaveBeenCalledWith("/devices/issue",{kind:"replace",confirmed:true}));
  expect(await screen.findByText("ABCD1234ABCD1234ABCD")).toBeInTheDocument();
  expect(issue).toBeDisabled();
  await user.click(screen.getByRole("button",{name:"Hide code"}));
  expect(screen.queryByText("ABCD1234ABCD1234ABCD")).toBeNull();
});

it("reviews and revokes one installed session without signing out the browser", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get).mockResolvedValueOnce({data:{data:{profile:"cloud"}}})
    .mockResolvedValueOnce({data:{data:[{id:8,device:"ezPos windows",created_at:"2026-01-02T03:04:05Z"}]}})
    .mockResolvedValueOnce({data:{data:[]}});
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    render(<DeviceEnrollment terminals={[]} branch="Main"/>);
    await user.click(screen.getByRole("button",{name:"Review my installed apps"}));
    await user.click(await screen.findByRole("button",{name:"Sign out session #8"}));
    expect(await screen.findByText("No active installed sessions.")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledExactlyOnceWith("/auth/device/revoke",{sessionId:8});
  } finally { confirm.mockRestore(); }
});
