import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CfdManageDialog } from "./CfdManageDialog";

const { list, revoke, permission } = vi.hoisted(() => ({
  list: vi.fn(), revoke: vi.fn(), permission: vi.fn(),
}));
vi.mock("./cfd.api", () => ({ listDisplaysApi: list, revokeDisplayApi: revoke, pairCfdApi: vi.fn() }));
vi.mock("@/auth/sessionStore", () => ({ hasPermission: permission }));
vi.mock("@/components/ui/toast", () => ({ toast: { add: vi.fn() } }));

const targets = "ezpos.cfd.pushDisplayIds";
const paired = { id: 9, name: "Register screen", status: "active", nativeBound: true };

afterEach(() => {
  localStorage.removeItem(targets);
  vi.resetAllMocks();
});

it("removes stale register targets and keeps web cart controls for legacy displays", async () => {
  const user = userEvent.setup();
  localStorage.setItem(targets, "[9,8]");
  list.mockResolvedValue([paired, { id: 8, name: "Web screen", status: "active" }]);
  render(<CfdManageDialog />);
  await user.click(screen.getByRole("button", { name: "Display" }));
  expect(await screen.findByText("Paired register only")).toBeTruthy();
  await waitFor(() => expect(localStorage.getItem(targets)).toBe("[8]"));
  expect(screen.queryByRole("button", { name: "Push here" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Pushing cart" }));
  expect(localStorage.getItem(targets)).toBe("[]");
  await user.click(screen.getByRole("button", { name: "Push here" }));
  expect(localStorage.getItem(targets)).toBe("[8]");
});

it("allows a settings manager to revoke a register display without offering cart pushes", async () => {
  const user = userEvent.setup();
  permission.mockImplementation(p => p === "settings.edit");
  list.mockResolvedValueOnce([paired]).mockResolvedValue([{ ...paired, status: "revoked" }]);
  render(<CfdManageDialog />);
  await user.click(screen.getByRole("button", { name: "Display" }));
  const button = await screen.findByRole("button", { name: "Revoke" });
  expect(screen.queryByRole("button", { name: "Push here" })).toBeNull();
  await user.click(button);
  expect(revoke).toHaveBeenCalledWith(9);
  expect(await screen.findByText("revoked")).toBeTruthy();
});
