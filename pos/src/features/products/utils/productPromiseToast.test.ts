import { expect, it, vi } from "vitest";
import { defaultValues } from "../constants/form-defaults";
import { productSchema } from "../product.schema";
import { createProductPromiseToast } from "./productPromiseToast";

it("returns the created product ID to the form", async () => {
  const data = productSchema.parse({ ...defaultValues, name: "Notebook", unitId: 1, trackingType: "none" });
  const created = { success: true, message: "Product created", data: { productId: 42 } };
  const createProduct = vi.fn().mockResolvedValue(created);

  await expect(createProductPromiseToast(data, createProduct)).resolves.toEqual(created);
  expect(createProduct).toHaveBeenCalledWith(data);
});
