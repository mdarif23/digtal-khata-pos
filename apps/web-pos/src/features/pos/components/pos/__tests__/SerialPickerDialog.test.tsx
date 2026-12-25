import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import api from "@/api/axios.js";
import { SerialPickerDialog } from "../SerialPickerDialog";

vi.mock("@/api/axios.js", () => ({ default: { get: vi.fn() } }));
const get = vi.mocked(api.get);
const props = {
  serialDialogOpen: true, variantId: 11, selected: [],
  onConfirm: vi.fn(), setSerialDialogOpen: vi.fn(),
};
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("does not show zero stock during loading and refreshes new receipts without reloading the POS", async () => {
  get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: ["S-002", "S-003"] });
  const user = userEvent.setup();
  render(<SerialPickerDialog {...props} />);
  expect(screen.getByRole("status")).toHaveTextContent("Loading serial numbers");
  expect(screen.queryByText(/In stock: 0/)).toBeNull();
  expect(await screen.findByText(/No serial numbers available/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Refresh serials" }));
  await user.click(await screen.findByLabelText("S-003"));
  expect(screen.getByText(/In stock: 2/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Confirm (1)" }));
  expect(props.onConfirm).toHaveBeenCalledWith(["S-003"]);
});

it("aborts an old request on close and rejects confirmation of missing serials on reopen", async () => {
  get.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce({ data: ["new"] });
  const { rerender } = render(<SerialPickerDialog {...props} />);
  const signal = get.mock.calls[0]![1]!.signal!;
  rerender(<SerialPickerDialog {...props} serialDialogOpen={false} />);
  expect(signal.aborted).toBe(true);
  rerender(<SerialPickerDialog {...props} selected={["old"]} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("No longer available: old");
  expect(screen.getByRole("button", { name: "Confirm (1)" })).toBeDisabled();
  expect(await screen.findByLabelText("new")).toBeVisible();
});

it("distinguishes a request failure from an empty branch", async () => {
  get.mockRejectedValueOnce(Error("timeout"));
  render(<SerialPickerDialog {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load");
  expect(screen.queryByText(/No serial numbers available/)).toBeNull();
  expect(screen.getByRole("button", { name: "Refresh serials" })).toBeEnabled();
});
