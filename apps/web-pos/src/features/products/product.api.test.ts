import { afterEach, expect, it, vi } from "vitest";
import axios from "@/api/axios";
import { attachProductImageIfAny } from "./product.api";

vi.mock("@/api/axios", () => ({ default: { post: vi.fn() } }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("does not register an image if storage rejects the upload", async () => {
  vi.mocked(axios.post).mockResolvedValueOnce({
    data: { data: { objectKey: "products/test.png", uploadUrl: "https://storage.example.test/test.png" } },
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 403 })));

  const file = new File(["test"], "test.png", { type: "image/png" });
  await expect(attachProductImageIfAny(42, file)).rejects.toThrow("Image upload failed (403)");
  expect(axios.post).toHaveBeenCalledTimes(1);
  expect(axios.post).toHaveBeenCalledWith("/products/42/images/presign", {
    contentType: "image/png",
    sizeBytes: file.size,
  });
});
