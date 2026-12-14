import type { Request, Response } from "express";

// Match Express routing semantics before deciding which operation to execute.
export function storefrontPath(req: Request) {
  return req.path.toLowerCase().replace(/\/$/, "");
}

export function inventoryQuery(req: Request, res: Response) {
  const tokens = String(req.query.variantIds ?? "").split(",");
  const requested = tokens
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647);
  const unique = [...new Set(requested)];
  const truncated = unique.length > 200;
  if (
    storefrontPath(req).startsWith("/api/v2/") &&
    (typeof req.query.variantIds !== "string" ||
      requested.length !== tokens.length ||
      requested.length > 200 ||
      tokens.some((s) => !/^\d+$/.test(s.trim())))
  ) {
    res.status(400).json({ success: false, message: "Send at most 200 valid variant IDs." });
    return null;
  }
  if (!unique.length) {
    res.status(400).json({ success: false, message: "Provide variantIds as a comma-separated list." });
    return null;
  }
  if (truncated) res.set("X-Ezpos-Truncated", "true");
  return { variantIds: unique.slice(0, 200), truncated };
}

export function validCatalogQuery(req: Request, res: Response) {
  const { page, pageSize, brandId, categoryId, sort, search } = req.query;
  const valid = (value: unknown, max = 2147483647) =>
    value === undefined ||
    (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= max);
  const strict = storefrontPath(req).startsWith("/api/v2/");
  if (
    valid(page) &&
    valid(pageSize, strict ? 50 : 2147483647) &&
    valid(brandId) &&
    valid(categoryId) &&
    (!strict ||
      ((search === undefined || typeof search === "string") &&
        (sort === undefined ||
          (typeof sort === "string" && ["newest", "price_asc", "price_desc", "name"].includes(sort)))))
  )
    return true;
  res
    .status(400)
    .json({
      success: false,
      message:
        "Check the filters and sort order. Use positive integer IDs and pages, with 1–50 products per page.",
    });
  return false;
}
