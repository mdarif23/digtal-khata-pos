import type { Request,Response } from "express";
import { z } from "zod";
import { pool } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";

// Multiple offline keys may share the short printed prefix. Return every
// candidate, never choose an arbitrary receipt for the caller.
export async function receiptLookup(req:Request,res:Response) {
  const key=z.string().trim().min(1).max(160).safeParse(req.query.reference);
  if(!key.success) return res.status(400).json({message:"Enter the original receipt reference."});
  try {
    const result=await pool.query(`SELECT r.origin_uuid,r.sale_id,r.business_day,r.counter_id,r.register_id,r.shift_id,r.cashier_id,
      r.provisional,r.browser_key,r.store_invoice,r.confirmed_invoice,r.delivery_state,r.currency,r.digest,
      r.facts->>'total' AS total,r.facts->>'due' AS original_due,r.facts->>'change' AS change,s.status,s.due_amount AS current_due,
      (SELECT count(*)::int FROM receipt_reviews v WHERE v.business_id=r.business_id AND v.origin_uuid=r.origin_uuid) reviews
      FROM receipt_status r JOIN sales s ON s.business_id=r.business_id AND s.id=r.sale_id
      WHERE r.business_id=$1 AND r.location_id=$2 AND (r.provisional=upper($3) OR r.browser_key=$3 OR
        r.store_invoice=$3 OR r.confirmed_invoice=$3 OR r.origin_uuid::text=lower($3) OR r.sale_id::text=$3)
      ORDER BY r.created_at DESC LIMIT 51`,[getBusinessId(req),getLocationId(req),key.data]);
    if(result.rows.length>50) return res.status(409).json({message:"Enter the full sale UUID to narrow these results."});
    return res.set("Cache-Control","no-store").json({data:result.rows});
  }catch(error){return sendSafeError(res,error,"Receipt lookup failed.");}
}

// Aggregate money once per sale. Payments and inventory expand independently
// so a split payment never doubles tax, change, discount or stock consumption.
export async function dailyReceipts(req:Request,res:Response) {
  const day=z.iso.date().optional().safeParse(req.query.day);
  if (!day.success) return res.status(400).json({message:"Use a valid business date."});
  try {
    const result=await pool.query(`WITH branch AS (
      SELECT coalesce($3::date,(now() AT TIME ZONE timezone)::date) AS day FROM businesses WHERE id=$1
    ), receipts AS (
      SELECT r.*,s.status,s.due_amount,
        coalesce((SELECT sum((p->>'amount')::numeric) FROM jsonb_array_elements(facts->'payments') p),0) AS paid,
        coalesce((SELECT sum(coalesce((p->>'tendered')::numeric,(p->>'amount')::numeric))
          FROM jsonb_array_elements(facts->'payments') p WHERE p->>'method'='cash'),0) AS cash_received,
        coalesce((SELECT sum((p->>'amount')::numeric) FROM jsonb_array_elements(facts->'charges') p),0) AS charges,
        coalesce((SELECT sum((p->>'amount')::numeric) FROM jsonb_array_elements(facts->'coupons') p),0) AS coupon
      FROM receipt_status r JOIN sales s ON s.id=r.sale_id AND s.business_id=r.business_id
      WHERE r.business_id=$1 AND r.location_id=$2 AND r.business_day=(SELECT day FROM branch)
    ), dimensions AS (
      SELECT *,dense_rank() OVER(ORDER BY origin_generation,counter_id,register_id,shift_id,currency,delivery_state) AS bucket
      FROM receipts
    ), amounts AS (
      SELECT bucket,origin_generation,counter_id,register_id,shift_id,currency,delivery_state,
        count(*)::int AS receipts,sum((facts->>'total')::numeric) AS total,sum(paid) AS paid,
        sum(cash_received) AS cash_received,sum((facts->>'change')::numeric) AS change,
        sum((facts->>'due')::numeric) AS due,sum(due_amount) AS outstanding,
        sum((facts->>'vat')::numeric) AS tax,sum((facts->>'discount')::numeric+coupon) AS discounts,
        sum(charges) AS charges,sum((facts->>'deliveryFee')::numeric) AS delivery,
        sum(abs((facts->>'total')::numeric-paid-(facts->>'due')::numeric)) AS difference,
        count(*) FILTER (WHERE status='cancelled')::int AS cancelled,
        count(*) FILTER (WHERE status='refunded')::int AS refunded
      FROM dimensions GROUP BY bucket,origin_generation,counter_id,register_id,shift_id,currency,delivery_state
    ), tenders AS (
      SELECT bucket,p->>'method' AS method,sum((p->>'amount')::numeric) AS amount
      FROM dimensions CROSS JOIN LATERAL jsonb_array_elements(facts->'payments') p GROUP BY 1,2
    ), stock AS (
      SELECT bucket,p->>'variant' AS variant,sum((p->>'delta')::numeric) AS delta
      FROM dimensions CROSS JOIN LATERAL jsonb_array_elements(facts->'inventory') p GROUP BY 1,2
    )
    SELECT day::text,coalesce((SELECT jsonb_agg((to_jsonb(a)-'bucket')||jsonb_build_object(
      'tenders',coalesce((SELECT jsonb_object_agg(method,amount) FROM tenders t WHERE t.bucket=a.bucket),'{}'),
      'stock',coalesce((SELECT jsonb_object_agg(variant,delta) FROM stock st WHERE st.bucket=a.bucket),'{}'))
      ORDER BY bucket) FROM amounts a),'[]') AS groups FROM branch`,
      [getBusinessId(req),getLocationId(req),day.data ?? null]);
    return res.set("Cache-Control","no-store").json({data:result.rows[0]});
  }catch(error){return sendSafeError(res,error,"Unable to reconcile the branch day.");}
}

const review=z.strictObject({
  origin:z.string().uuid(),requestId:z.string().uuid(),reason:z.string().trim().min(8).max(500),
  type:z.enum(["refund","void","collection","note"]),id:z.number().int().positive().optional(),
});
export async function linkCorrection(req:Request,res:Response) {
  const parsed=review.safeParse(req.body);
  if(!parsed.success || (parsed.data.type==="note")!==(parsed.data.id===undefined))
    return res.status(400).json({message:"Provide a reason and an existing correction reference, or a review note."});
  const {origin,requestId,reason,type,id}=parsed.data;
  const args=[getBusinessId(req),getLocationId(req),origin,req.user!.id,reason,type,id??null,requestId];
  try {
    const inserted=await pool.query(`INSERT INTO receipt_reviews
      (business_id,location_id,origin_uuid,reviewer_id,reason,correction_type,correction_id,request_id)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8 FROM accepted_receipts r JOIN sales s ON s.business_id=r.business_id AND s.id=r.sale_id
      WHERE r.business_id=$1 AND r.location_id=$2 AND r.origin_uuid=$3 AND (
        $6='note' OR ($6='void' AND s.id=$7 AND s.status='cancelled') OR
        ($6='refund' AND EXISTS(SELECT FROM sale_refunds f WHERE f.business_id=$1 AND f.sale_id=s.id AND f.id=$7)) OR
        ($6='collection' AND EXISTS(SELECT FROM sale_payments p WHERE p.business_id=$1 AND p.sale_id=s.id AND p.id=$7
          AND p.id<>ALL(r.initial_payment_ids))))
      ON CONFLICT DO NOTHING RETURNING id`,args);
    const existing=inserted.rows[0] ?? (await pool.query(`SELECT id FROM receipt_reviews WHERE business_id=$1 AND location_id=$2
      AND origin_uuid=$3 AND reviewer_id=$4 AND reason=$5 AND correction_type=$6 AND correction_id IS NOT DISTINCT FROM $7
      AND request_id=$8`,args)).rows[0];
    if(!existing) return res.status(409).json({message:"Check the original receipt, correction and request ID."});
    return res.status(inserted.rowCount?201:200).json({data:existing});
  }catch(error){return sendSafeError(res,error,"Unable to register receipt review.");}
}
