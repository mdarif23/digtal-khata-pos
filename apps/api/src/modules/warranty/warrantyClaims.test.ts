import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { sql, type SQL } from "drizzle-orm";
import { db, pool } from "../../db/schema/index.js";
import { readSaleReceipt } from "../sales/queries/receipt.js";
import { getWarrantyCertificate, listWarranties, lookupWarranties } from "./warranty.service.js";
import { claimInspectionSchema, warrantyClaimCreateSchema } from "./warranty.schemas.js";
import { createClaim, getClaimDetail, updateClaimInspection } from "./warrantyClaims.service.js";

const input = { warrantyId: 1, reportedProblem: "Test claim only" };
it("accepts valid calendar days, ISO instants and omitted dates for claim creation and inspection", () => {
  for (const receivedDate of ["2026-12-24", "2026-12-24T05:00:00Z", undefined]) {
    for (const claimType of ["repair", "service"]) {
      assert.equal(warrantyClaimCreateSchema.safeParse({ ...input, claimType, receivedDate }).success, true);
    }
    assert.equal(claimInspectionSchema.safeParse({ receivedDate }).success, true);
  }
  for (const receivedDate of ["2026-02-29", "not a date"]) {
    assert.equal(warrantyClaimCreateSchema.safeParse({ ...input, receivedDate }).success, false);
    assert.equal(claimInspectionSchema.safeParse({ receivedDate }).success, false);
  }
});

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);
describe("warranty claim and certificate integration", { skip: !enabled }, () => {
  after(async () => { await pool.end(); });
  it("stores business-local claim dates and serves the issued terms on certificates and POS receipts", async () => {
    const database = await db.execute<{ name: string }>(sql`SELECT current_database() AS name`);
    assert.equal(database.rows[0]?.name, "ezpos_test", "Only the disposable integration database is allowed");
    const insert = async (query: SQL) => (await db.execute<{ id: number }>(query)).rows[0]!.id;
    const key = randomUUID();
    const actor = await insert(sql`INSERT INTO users (email,password_hash,full_name)
      VALUES (${key + "@example.invalid"},'fixture','Warranty fixture') RETURNING id`);
    const business = await insert(sql`INSERT INTO businesses (slug,name,created_by_user_id,timezone)
      VALUES (${key},'Test warranty store',${actor},'Asia/Dhaka') RETURNING id`);
    const location = await insert(sql`INSERT INTO locations (business_id,name) VALUES (${business},'Main') RETURNING id`);
    const product = await insert(sql`INSERT INTO products (business_id,name) VALUES (${business},'Test product') RETURNING id`);
    const variant = await insert(sql`INSERT INTO product_variants (business_id,product_id,sku,selling_price)
      VALUES (${business},${product},'TEST',100) RETURNING id`);
    const sale = await insert(sql`INSERT INTO sales (business_id,location_id,final_total)
      VALUES (${business},${location},100) RETURNING id`);
    const item = await insert(sql`INSERT INTO sale_items (business_id,sale_id,variant_id,quantity,selling_price,cost_at_sale,line_total)
      VALUES (${business},${sale},${variant},1,100,40,100) RETURNING id`);
    const warrantyId = await insert(sql`INSERT INTO customer_warranties
      (business_id,location_id,warranty_number,sale_id,sale_item_id,product_id,variant_id,provider,warranty_type,
       duration,duration_unit,terms,start_date,expiry_date)
      VALUES (${business},${location},'WRN-1',${sale},${item},${product},${variant},'seller','comprehensive',
       12,'months','Test terms','2025-12-23T18:00:00Z',now()+interval '1 year') RETURNING id`);
    const claim = await createClaim(business, actor, warrantyClaimCreateSchema.parse({
      ...input, warrantyId, claimType: "service", receivedDate: "2026-12-24",
    }));
    assert.equal(claim.receivedDate?.toISOString(), "2026-12-23T18:00:00.000Z");
    assert.equal((await getClaimDetail(business, claim.id)).receivedDay, "2026-12-24");
    await updateClaimInspection(business, actor, claim.id, { receivedDate: "2026-12-25" });
    assert.equal((await getClaimDetail(business, claim.id)).receivedDay, "2026-12-25");
    const certificate = await getWarrantyCertificate(business, warrantyId);
    assert.equal(certificate.warranty.timezone, "Asia/Dhaka");
    assert.equal((await lookupWarranties(business, "number", "WRN-1"))[0]?.timezone, "Asia/Dhaka");
    assert.equal(certificate.warranty.warranty.terms, "Test terms");
    assert.equal(certificate.warranty.productName, "Test product");
    const receipt = await readSaleReceipt(business, sale);
    assert.equal(receipt.items[0]?.warranty?.terms, "Test terms");
    assert.equal(receipt.items[0]?.warranty?.timezone, "Asia/Dhaka");
    const onDay = (day: string) => listWarranties(business, {
      dateFrom: day, dateTo: day, status: "all", page: 1, pageSize: 10,
    });
    assert.equal((await onDay("2025-12-23")).total, 0);
    assert.equal((await onDay("2025-12-24")).rows[0]?.id, warrantyId);
  });
});
