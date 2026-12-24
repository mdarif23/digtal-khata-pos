import { expect, it, vi } from "vitest";
import api from "@/api/axios.js";
import { fetchBatchSnapshots } from "./batchSnapshots.js";

vi.mock("@/api/axios.js", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(api.post);
const ids = Array.from({ length: 751 }, (_, i) => i + 1);

it("loads variants past 500, keeps FEFO order and clears sold-out batches", async () => {
  post.mockReset().mockResolvedValue({data: {data: []}})
    .mockResolvedValueOnce({ data: { data: [{ variantId: 2, id: 5 }, { variantId: 2, id: 3 }] } });
  const rows = await fetchBatchSnapshots([...ids, 2], () => true);
  expect(post).toHaveBeenCalledTimes(4);
  expect(rows).toHaveLength(751);
  expect(rows[1]?.batches).toEqual([{ id: 5 }, { id: 3 }]);
  expect(rows.at(-1)).toEqual({ variantId: 751, batches: [] });
});
it("preserves scan codes and rejects duplicate batch identities", async () => {
  const batch = { variantId: 1, id: 7, scanCode: "stable" };
  post.mockReset().mockResolvedValueOnce({data:{data:[batch]}}).mockResolvedValueOnce({data:{data:[batch,batch]}});
  expect((await fetchBatchSnapshots([1],()=>true))[0]?.batches[0]?.scanCode).toBe("stable");
  await expect(fetchBatchSnapshots([1],()=>true)).rejects.toThrow("duplicate");
});
it("rejects interrupted downloads, register switches and foreign rows", async () => {
  post.mockReset().mockResolvedValueOnce({ data: { data: [] } }).mockRejectedValueOnce(new Error("disconnect"));
  await expect(fetchBatchSnapshots(ids, () => true)).rejects.toThrow("disconnect");
  post.mockResolvedValueOnce({ data: { data: [] } });
  let checks = 0;
  await expect(fetchBatchSnapshots(ids, () => ++checks === 1)).rejects.toThrow("interrupted");
  post.mockResolvedValueOnce({ data: { data: [{ variantId: 251 }] } });
  await expect(fetchBatchSnapshots(ids, () => true)).rejects.toThrow("Unexpected");
});
