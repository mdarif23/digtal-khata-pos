import { pool } from "../../db/schema/index.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { lookupBarcode } from "../barcodes/barcodes.service.js";
import { getPosSettings, type EmbeddedBarcodeConfig } from "../posSettings/posSettings.service.js";
import { advancedEnabled } from "../pricing/registerPricing.js";

const defaultScale:EmbeddedBarcodeConfig={
  prefixes:["20","21"],pluLength:5,valueLength:5,decimals:3,mode:"weight",hasCheckDigit:true,
};

// Match the entire scale label. A malformed value must never ring one loose piece.
export function scaleLabel(raw:string, config:EmbeddedBarcodeConfig=defaultScale) {
  const prefix=config.prefixes.find(p=>raw.startsWith(p) &&
    raw.length===p.length+config.pluLength+config.valueLength+Number(config.hasCheckDigit));
  if(!prefix || !/^\d+$/.test(raw)) return;
  if(config.mode!=="weight") throw new BadRequestError("Use reviewed pricing for a price-embedded label.");
  if(config.hasCheckDigit){
    let sum=0;
    for(let i=raw.length-1;i>=0;i--) sum+=Number(raw[i])*((raw.length-i)%2?1:3);
    if(sum%10) throw new BadRequestError("Invalid scale check digit. Rescan the label.");
  }
  const end=prefix.length+config.pluLength;
  const weight=Number(raw.slice(end,end+config.valueLength))/10**config.decimals;
  if(weight<=0 || weight>99999 || Math.round(weight*1000)/1000!==weight)
    throw new BadRequestError("Check the weight and scale precision.");
  return {barcode:raw.slice(0,end),weight};
}

export async function installedBarcode(businessId:number,raw:string,tracking:boolean) {
  const config=(await getPosSettings(businessId)).embeddedBarcode;
  const scale=scaleLabel(raw,config??defaultScale);
  const code=scale?.barcode??raw;
  // A shelf SKU can collide with an alias or another product's primary barcode.
  // Resolve by identity and unit together, including variant-specific pack precedence.
  const {rows}=await pool.query(
    `WITH hits AS (
       SELECT id AS variant_id,NULL::int AS unit FROM product_variants
         WHERE business_id=$1 AND (barcode=$2 OR sku=$2)
       UNION SELECT variant_id,uom_conversion_id FROM variant_barcode_aliases
         WHERE business_id=$1 AND barcode=$2
     )
     SELECT h.*,v.sold_by_weight, c.conversion_factor AS factor,
       ($3::text IS NOT NULL AND (
         EXISTS(SELECT 1 FROM product_variants WHERE business_id=$1 AND (barcode=$3 OR sku=$3))
         OR EXISTS(SELECT 1 FROM variant_barcode_aliases WHERE business_id=$1 AND barcode=$3)
       )) AS full_label_registered,
       EXISTS(SELECT 1 FROM product_unit_conversions alt WHERE alt.business_id=$1 AND alt.product_id=v.product_id
         AND alt.unit_id=c.unit_id AND alt.variant_id=v.id AND alt.status='active' AND alt.is_sale_enabled
         AND c.variant_id IS NULL) AS superseded
     FROM hits h JOIN product_variants v ON v.id=h.variant_id AND v.business_id=$1
     LEFT JOIN product_unit_conversions c ON c.business_id=$1 AND c.id=h.unit AND c.product_id=v.product_id
       AND (c.variant_id IS NULL OR c.variant_id=h.variant_id) AND c.status='active' AND c.is_sale_enabled
     LIMIT 2`,[businessId,code,scale?raw:null]);
  if(!rows.length) return {matchType:"not_found" as const};
  // A valid weight label may also be a complete shelf or package code.
  if(rows.length>1 || rows[0].full_label_registered) return {matchType:"ambiguous" as const,detail:"Multiple barcode matches. Search by product and check its unit."};
  const hit=rows[0];
  const match=await lookupBarcode(businessId,code);
  if(match.matchType==="not_found" || match.matchType==="ambiguous") return match;
  if(match.variantId!==hit.variant_id || match.productStatus!=="active" || match.variantStatus!=="active" ||
     (match.unit?.conversionId??null)!==hit.unit ||
     (hit.unit && (!advancedEnabled() || hit.superseded || !Number.isSafeInteger(Number(hit.factor)) ||
        Number(hit.factor)<1 || Number(hit.factor)!==match.unit?.conversionFactor)))
    throw new ConflictError("Review the active product and its current selling unit.");
  const tracked=match.trackingType==="batch" || match.trackingType==="serial";
  if(tracked && !tracking) throw new ForbiddenError("Connected stock selection requires inventory access.");
  if(scale && (!advancedEnabled() || !hit.sold_by_weight || tracked || hit.unit))
    throw new BadRequestError("A scale label must identify a weighed base unit.");
  return {...match,...(scale && {weight:scale.weight})};
}
