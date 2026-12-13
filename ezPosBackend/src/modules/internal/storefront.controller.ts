import {checkoutMetric} from "../storefronts/operations.js";
import {growth} from "../storefronts/growth.js";
import { offers, purchasePaths, requirePath } from "../storefronts/sellability.js";
import type { Request, Response } from "express";
import { and, eq, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { customers } from "../../db/schema/customers.js";
import { locations } from "../../db/schema/locations.js";
import { sales } from "../../db/schema/sales.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { STEADFAST_TRACKING_PAGE } from "../commerce/steadfast.client.js";
import { storefronts } from "../../db/schema/storefronts.js";
import { storefrontPages } from "../../db/schema/storefrontPages.js";
import { storefrontPublishVersions } from "../../db/schema/storefrontPublishVersions.js";
import {
  listStorefrontProducts,
  getStorefrontProduct,
  listStorefrontCategories,
  listStorefrontBrands,
} from "../storefront/storefront.catalog.service.js";
import type { StorefrontContext } from "../../middleware/storefront.js";
import {
  createOnlineOrder,
  OnlineOrderTotalChanged,
} from "../commerce/orders.service.js";
import {
  initiateOrderPayment,
  verifyOrderPayment,
} from "../commerce/orderPayments.service.js";
import {
  listShopperOrders,
  loginShopper,
  registerShopper,
  resolveShopper,
} from "../storefronts/shoppers.service.js";
import { sendSafeError } from "../../utils/safeError.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";

/**
 * Shopper-facing internal endpoints for the ezPosStorefront renderer.
 * Authenticated by the shared internal token (x-internal-token) — never by
 * user sessions or storefront API keys. All reads are scoped to the
 * storefront's business; catalog reads honor the storefront's opt-in
 * visibility; orders flow through the unified online-order workflow
 * (server-side prices, reservations, FIFO stock consumption).
 *
 * SECURITY CONTRACT: only public fields are ever returned — no cost,
 * supplier, or private inventory data.
 */

function parseId(raw: string, label: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError(`A valid ${label} is required.`);
  }
  return id;
}

async function requirePublishedStorefront(storefrontId: number,preview?:unknown) {
  const [row] = await db
    .select({
      id: storefronts.id,
      businessId: storefronts.businessId,
      status: storefronts.status,
      analyticsEnabled: storefronts.analyticsEnabled,
      storePickupEnabled: storefronts.storePickupEnabled,
      mode: businesses.mode,
      businessStatus: businesses.status,
    })
    .from(storefronts)
    .innerJoin(businesses, eq(businesses.id, storefronts.businessId))
    .where(eq(storefronts.id, storefrontId))
    .limit(1);
  if (!row) throw new NotFoundError("Storefront not found.");
  if (row.businessStatus === "suspended" || row.status === "suspended") {
    throw new BadRequestError("This store is not accepting orders right now.");
  }
  if (row.status !== "published" && !(row.status==="draft"&&typeof preview==="string"&&(await (await import("../storefronts/previewToken.js")).verifyPreviewToken(preview))?.storefrontId===storefrontId)) {
    throw new BadRequestError("This store is not open yet.");
  }
  if (row.mode === "physical_only") {
    throw new BadRequestError("This store cannot accept online orders.");
  }
  return row;
}

function catalogContext(businessId: number): StorefrontContext {
  return {
    keyId: 0,
    businessId,
    integrationId: null,
    scopes: [],
    isPublishable: false,
    mode: "online_only",
  };
}

/** Full render payload: published config + pages + delivery zones. */
export async function getConfig(req: Request, res: Response) {
  try {
    const storefrontId = parseId(String(req.query.storefrontId ?? ""), "storefront ID");
    const previewToken = typeof req.query.preview === "string" ? req.query.preview : "";
    const { verifyPreviewToken } = await import("../storefronts/previewToken.js");

    const [storefront] = await db
      .select()
      .from(storefronts)
      .where(eq(storefronts.id, storefrontId))
      .limit(1);
    if (!storefront) throw new NotFoundError("Storefront not found.");

    const isPreview =
      previewToken !== "" &&
      (await verifyPreviewToken(previewToken))?.storefrontId === storefrontId;

    let snapshot:typeof storefrontPublishVersions.$inferSelect|undefined;
    let config: Record<string, unknown> | null = null;
    if (isPreview) {
      config = storefront.draftConfig;
    } else {
      if (storefront.status !== "published" || !storefront.publishedVersionId) {
        return res.status(200).json({ success: true, data: { available: false } });
      }
      const [version] = await db
        .select()
        .from(storefrontPublishVersions)
        .where(eq(storefrontPublishVersions.id, storefront.publishedVersionId))
        .limit(1);
      if (!version) {
        return res.status(200).json({ success: true, data: { available: false } });
      }
      snapshot=version;config = version.config;
    }

    const pages = snapshot?.pages??await db
      .select({
        id: storefrontPages.id,
        slug: storefrontPages.slug,
        title: storefrontPages.title,
        blocks: storefrontPages.blocks,
        seoTitle: storefrontPages.seoTitle,
        seoDescription: storefrontPages.seoDescription,
        isPublished: storefrontPages.isPublished,
      })
      .from(storefrontPages)
      .where(eq(storefrontPages.storefrontId, storefrontId));
    const paths = await purchasePaths(storefrontId);
    const cfg=await growth(storefrontId);
    const pickupLocation = paths.pickup ? paths.pickupBranches[0] : null;
    const zones = paths.delivery ? paths.zones.map(({id,name,areas,rate,remoteFee,freeThreshold,estimatedDaysMin,estimatedDaysMax}) =>
      ({id,name,areas,rate,remoteFee,freeThreshold,estimatedDaysMin,estimatedDaysMax})) : [];
    res.status(200).json({
      success: true,
      data: {
        growth:{reviews:cfg.reviews,alerts:cfg.alerts,recovery:cfg.recovery,feed:!isPreview&&cfg.feed,support:cfg.support,social:cfg.social,coupons:cfg.couponIds.length>0,ads:!isPreview&&storefront.analyticsEnabled&&(cfg.ga||cfg.capi||cfg.pixel),pixel:process.env.NODE_ENV==="production"&&!isPreview&&storefront.analyticsEnabled&&!cfg.test&&cfg.pixel?process.env["STOREFRONT_PIXEL_"+storefrontId]:undefined},
        available: true,
        source: isPreview ? "preview" : "published",
        storefront: {
          id: storefront.id,
          businessId: storefront.businessId,
          name: storefront.name,
          subdomain: storefront.subdomain,
          themeId: snapshot?.themeId??storefront.themeId,
          config,
          seo: snapshot?snapshot.seo:storefront.seo ?? null,
          contact: snapshot?snapshot.contact:storefront.contact ?? null,
          flags: {
            storePickupEnabled: Boolean(pickupLocation),
            analyticsEnabled: !isPreview&&storefront.analyticsEnabled,
            searchIndexingEnabled: !isPreview&&storefront.searchIndexingEnabled,
            refundDeliveryOnFullReturn: storefront.refundDeliveryOnFullReturn,
            shopperAccountsEnabled: storefront.shopperAccountsEnabled,
          },
        },
        pages: isPreview ? pages : pages.filter((page) => page.isPublished !== false),
        zones,
        paymentMethods: paths.delivery ? paths.methods : [],
        gatewayUnavailable:paths.gatewayDown,
        pickupBranches:paths.pickup?paths.pickupBranches:[],
        pickupLocation: pickupLocation ? { ...paths.pickupInfo, name: pickupLocation.name, address: pickupLocation.address, city: pickupLocation.city } : null,
      },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the storefront.");
  }
}

export async function getCatalog(req: Request, res: Response) {
  try {
    const storefrontId = parseId(String(req.query.storefrontId ?? ""), "storefront ID");
    const storefront = await requirePublishedStorefront(storefrontId,req.query.preview);

    const page = Number(req.query.page ?? "1");
    const search = typeof req.query.search === "string" ? req.query.search : undefined;
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;
    const brandId = req.query.brandId ? Number(req.query.brandId) : undefined;
    const sort =
      req.query.sort === "price_asc" ||
      req.query.sort === "price_desc" ||
      req.query.sort === "name"
        ? req.query.sort
        : "newest";

    const ctx = catalogContext(storefront.businessId);
    const [productsResult, categories, brands] = await Promise.all([
      listStorefrontProducts(ctx, {
        sitemap:req.query.sitemap==="1",collection:typeof req.query.collection==="string"?req.query.collection:undefined,
        search,
        categoryId,
        brandId,
        sort,
        page: Number.isInteger(page) && page > 0 ? page : 1,
        pageSize: req.query.feed==="1"?50:12,
        storefrontId,
      }),
      req.query.feed==="1"?[]:listStorefrontCategories(storefront.businessId),
      req.query.feed==="1"?[]:listStorefrontBrands(storefront.businessId),
    ]);

    res.status(200).json({
      success: true,
      data: { ...productsResult, categories, brands },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the catalog.");
  }
}

export async function getProduct(req: Request, res: Response) {
  try {
    const storefrontId = parseId(String(req.query.storefrontId ?? ""), "storefront ID");
    const storefront = await requirePublishedStorefront(storefrontId,req.query.preview);
    const productId = parseId(String(req.params.productId), "product ID");

    const product = await getStorefrontProduct(
      catalogContext(storefront.businessId),
      productId,
      { storefrontId },
    );
    if (!product) throw new NotFoundError("Product not found.");
    res.status(200).json({ success: true, data: product });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the product.");
  }
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

export function localPhone(raw:string){
 return raw.normalize("NFKC").replace(/[০-৯]/g,c=>String(c.charCodeAt(0)-2534)).replace(/[ ()\s-]/g,"").replace(/^(?:\+?88|0088)(?=01)/,"");
}
const checkoutSchema = z.object({
  storefrontSession: z.string().uuid().optional(),
  storefrontId: z.number().int().positive(),
  pickupBranchId:z.number().int().positive().optional(),
  customer: z.object({
    division:z.string().trim().max(80).optional(),thana:z.string().trim().max(100).optional(),landmark:z.string().trim().max(150).optional(),
    name: z.string().trim().min(2).max(120),
    phone: z.string().trim().max(30).transform(localPhone).refine(p=>/^01[3-9]\d{8}$/.test(p),"Enter a valid Bangladesh mobile number."),
    email: z.string().trim().email().max(255).optional(),
    address: z.string().trim().max(500).optional(),
    city: z.string().trim().max(100).optional(),
    area: z.string().trim().max(100).optional(),
    note: z.string().trim().max(500).optional(),
  }),
  lines: z
    .array(
      z.object({
        variantId: z.number().int().positive(),
        quantity: z.number().int().min(1).max(99),
      }),
    )
    .min(1)
    .max(50),
  /** Server re-validates the zone and computes the fee — never client trust. */
  deliveryZoneId: z.number().int().positive().nullable().optional(),
  storePickup: z.boolean().optional(),
  paymentMethod: z.enum(["cod", "sslcommerz"]).default("cod"),
  /**
   * The storefront origin the gateway should return the shopper to
   * (https, or http localhost for development). Only ever used to build
   * redirect URLs — never for any trust decision.
   */
  returnOrigin: z
    .string()
    .trim()
    .url()
    .refine((value) => value.startsWith("https://") || value.startsWith("http://localhost"), {
      message: "returnOrigin must be an https URL.",
    })
    .optional(),
  /** Shopper session bearer token (optional — guest checkout is default). */
  coupon:z.string().trim().max(60).optional(),campaign:z.string().max(50).optional(),source:z.string().max(30).optional(),referral:z.string().uuid().optional(),consent:z.boolean().optional(),
  shopperToken: z.string().trim().max(200).optional(),
  idempotencyKey: z.string().trim().min(8).max(80),
  reviewedLines: z.array(z.object({variantId:z.number().int().positive(),unitPrice:z.number().nonnegative()})).max(50).optional(),
  reviewedFullReturn: z.boolean().optional(),
  reviewedTotal: z.number().min(0).multipleOf(0.01).optional(),
});

export async function createCheckoutOrder(req: Request, res: Response) {
  let changed=false;
  try {
    if (req.body?.reviewOnly === true) {
      const parsed = checkoutSchema.pick({storefrontId:true,lines:true,pickupBranchId:true,deliveryZoneId:true}).safeParse(req.body);
      if (!parsed.success) throw new BadRequestError("Check cart quantities and remove unavailable items.");
      const {storefrontId, lines} = parsed.data;
      await requirePublishedStorefront(storefrontId);
      const paths = await purchasePaths(storefrontId);
      const chosen=parsed.data.pickupBranchId;
      const branch=chosen?paths.pickupBranches.find(b=>b.id===chosen)?.id:paths.zones.find(z=>z.id===parsed.data.deliveryZoneId)?.branchId;
      if(chosen&&!branch)throw new BadRequestError("Choose an available branch.");
      if(branch)paths.branch=paths.branches.find(b=>b.id===branch);
      const options = await offers(paths,{cart:lines,discover:!chosen&&!parsed.data.deliveryZoneId,variantIds:lines.map(l=>l.variantId)});
      const rows = lines.map(l=>{
        const v = options.get(l.variantId);
        return {variantId:l.variantId, price:v?.price, pickup:!!v?.pickup,
          reason:!v?"No longer listed":v.reason ?? (l.quantity>v.stock?"Reduce quantity":null)};
      });
      return res.status(200).json({success:true,data:{rows}});
    }
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.issues[0]?.message ?? "Invalid checkout data.",
      );
    }
    const input = parsed.data;
    const storefront = await requirePublishedStorefront(input.storefrontId);
    const method=input.storePickup?"pickup":input.paymentMethod;
    // Count validated submissions including retry responses. Sales remain the source for unique orders.
    res.once("finish",()=>{void checkoutMetric(storefront.id,method,res.statusCode===201?"accepted":
     changed?"changed":res.statusCode>=500?"error":"rejected")});
    if (!input.storePickup && (!input.customer.address || input.customer.address.length < 4 || !input.customer.city))
      throw new BadRequestError("Enter a delivery address and city.");
    const paths = await purchasePaths(storefront.id);
    const zone = requirePath(paths, !!input.storePickup, input.paymentMethod,input.deliveryZoneId,input.customer.city,input.customer.area,input.customer.thana);
    const deliveryLabel = zone?.name ?? "Store pickup";
    const shopper = input.shopperToken
      ? await resolveShopper(input.storefrontId, input.shopperToken)
      : null;

    if(input.shopperToken&&!shopper)throw new BadRequestError("Your session expired. Sign in or check out as a guest.");
    const orderInput = {
      growth:{coupon:input.coupon,source:input.source,referral:input.referral,consent:storefront.analyticsEnabled&&input.consent===true,campaign:storefront.analyticsEnabled?input.campaign:undefined},
      businessId: storefront.businessId,
      channel: "custom_storefront" as const,
      originStorefrontId: storefront.id,
      storefrontSession: storefront.analyticsEnabled ? input.storefrontSession : undefined,
      integrationId: null,
      customer: {
        name: input.customer.name,
        phone: input.customer.phone,
        email: input.customer.email ?? null,
        address: [
          input.customer.address,
          input.customer.area
            ? `${input.customer.area}, ${input.customer.city}`
            : input.customer.city,
        ]
          .filter(Boolean)
          .join(" · "),
      },
      lines: input.lines,
      idempotencyKey: input.idempotencyKey,
      ...(input.storePickup && { pickupStorefrontId: storefront.id }),
      paymentMethod: input.paymentMethod,
      deliveryZoneId: input.deliveryZoneId,
      reviewedLines: input.reviewedLines,
      reviewedFullReturn: input.reviewedFullReturn,
      reviewedTotal: input.reviewedTotal,
      shopperId: shopper?.id ?? null,
      // Structured shipping snapshot (module two §5.2) — kept separately from
      // the customer record so later customer edits never rewrite the order.
      shippingName: input.customer.name,
      shippingPhone: input.customer.phone ?? null,
      pickupBranchId:input.pickupBranchId,thana:input.customer.thana,
      shippingAddress: input.storePickup ? null : [input.customer.address,input.customer.landmark,input.customer.thana,input.customer.division].filter(Boolean).join(", "),
      shippingArea: input.storePickup ? null : input.customer.area ?? null,
      shippingCity: input.storePickup ? null : input.customer.city ?? null,
      deliveryInstructions: input.customer.note ?? null,
      note: `Storefront order — delivery: ${deliveryLabel}${input.customer.note ? ` — ${input.customer.note}` : ""}`,
    };

    // Online payment: order stays pending/unpaid with an active reservation;
    // the gateway session is returned and the order is confirmed only after
    // SERVER-side verification (IPN or post-redirect verify).
    if (input.paymentMethod === "sslcommerz") {
      if (!input.returnOrigin) {
        throw new BadRequestError(
          "The store misconfigured its payment return URL.",
        );
      }
      const payment = await initiateOrderPayment({
        ...orderInput,
        storefrontId: input.storefrontId,
        returnOrigin: input.returnOrigin,
      });
      res.status(201).json({
        success: true,
        message: "Order created — redirecting to the payment gateway.",
        data: {
          saleId: payment.saleId,
          invoiceNumber: payment.invoiceNumber,
          status: "pending",
          total: payment.amount,
          deliveryFee: payment.deliveryFee,
          currency: payment.currency,
          duplicated: false,
          payment: {
            gatewayUrl: payment.gatewayUrl,
            paymentId: payment.paymentId,
          },
        },
      });
      return;
    }

    const result = await createOnlineOrder(orderInput);

    const confirmed = result;
    res.status(201).json({
      success: true,
      message: "Order placed.",
      data: {
        saleId: confirmed.saleId,
        invoiceNumber: confirmed.invoiceNumber,
        status: confirmed.status,codConfirmBy:confirmed.codConfirmBy,
        total: confirmed.total,
        deliveryFee: result.deliveryFee,
        currency: confirmed.currency,
        duplicated: confirmed.duplicated,
      },
    });
  } catch (err) {
    if (err instanceof OnlineOrderTotalChanged) {
      changed=true;
      return res.status(409).json({ success: false, message: err.message, quote: err.quote });
    }
    sendSafeError(res, err, "Unable to place the order right now.");
  }
}

/** Shopper order tracking: invoice number + the phone used at checkout. */
export async function trackOrder(req: Request, res: Response) {
  try {
    const schema = z.object({
      storefrontId: z.number().int().positive(),
      invoiceNumber: z.string().trim().min(3).max(40),
      phone: z.string().trim().min(6).max(20),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.issues[0]?.message ?? "Enter your order number and phone.",
      );
    }
    const { invoiceNumber, phone, storefrontId } = parsed.data;
    const storefront = await requirePublishedStorefront(storefrontId);

    const [row] = await db
      .select({
        invoiceNumber: sales.invoiceNumber,
        status: sales.status,
        paymentStatus: sales.paymentStatus,
        fulfillmentStatus: sales.fulfillmentStatus,
        pickupStorefrontId: sales.pickupStorefrontId,
        pickupExpiresAt: sales.pickupExpiresAt,
        pickupCode: sales.pickupCode,
        checkoutPhone: sales.shippingPhone,
        locationName: locations.name,
        locationAddress: locations.address,
        locationCity: locations.city,
        courierProvider: saleShipments.courierProvider,
        courierBookingState: saleShipments.courierBookingState,
        courierStatus: saleShipments.courierStatus,
        courierReturnStatus: saleShipments.courierReturnStatus,
        courierTrackingNumber: saleShipments.trackingNumber,
        finalTotal: sales.finalTotal,
        createdAt: sales.createdAt,
        customerPhone: customers.phone,
      })
      .from(sales)
      .leftJoin(customers, and(eq(customers.id, sales.customerId), eq(customers.businessId, sales.businessId)))
      .leftJoin(locations, and(eq(locations.id, sales.locationId), eq(locations.businessId, sales.businessId)))
      .leftJoin(saleShipments, and(eq(saleShipments.saleId, sales.id), eq(saleShipments.businessId, sales.businessId)))
      .where(
        and(
          eq(sales.businessId, storefront.businessId),
          eq(sales.invoiceNumber, invoiceNumber),
          eq(sales.channel, "custom_storefront"),
          or(isNull(sales.originStorefrontId), eq(sales.originStorefrontId, storefrontId)),
          or(isNull(sales.pickupStorefrontId), eq(sales.pickupStorefrontId, storefrontId)),
        ),
      )
      .limit(1);

    const normalizedPhone = localPhone(phone);
    const legacyPhone = row?.pickupStorefrontId ? null : row?.customerPhone;
    const customerPhone = localPhone(row?.checkoutPhone ?? legacyPhone ?? "");
    if (!row || !normalizedPhone || customerPhone !== normalizedPhone) {
      // Same response for missing order and wrong phone — no enumeration oracle.
      throw new NotFoundError("No order matches those details.");
    }

    res.status(200).json({
      success: true,
      data: {
        invoiceNumber: row.invoiceNumber,
        status: row.status,
        paymentStatus: row.paymentStatus,
        fulfillmentStatus: row.fulfillmentStatus,
        courier: row.courierProvider === "steadfast" && row.courierBookingState === "booked" ? {
          name: "Steadfast", status: row.courierStatus, trackingNumber: row.courierTrackingNumber,
          returnStatus: row.courierReturnStatus,
          trackingUrl: row.courierTrackingNumber ? STEADFAST_TRACKING_PAGE : null,
        } : null,
        pickup: row.pickupStorefrontId === null ? null : {
          location: row.locationName, address: row.locationAddress, city: row.locationCity, expiresAt: row.pickupExpiresAt,
          code: row.status === "pending" && row.fulfillmentStatus === "ready_for_pickup" && row.pickupExpiresAt && row.pickupExpiresAt > new Date() ? row.pickupCode : null,
        },
        total: Number(row.finalTotal ?? 0),
        createdAt: row.createdAt,
      },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to look up the order right now.");
  }
}

// ---------------------------------------------------------------------------
// Order payment verification (post-redirect; IPN funnels separately)
// ---------------------------------------------------------------------------

/**
 * Called by the renderer when the shopper returns from the gateway. The
 * redirect itself never marks anything paid — this triggers the shared
 * server-side verify core (gateway validation + amount match + ledger +
 * stock consumption), which is idempotent and also fed by the IPN.
 */
export async function verifyOrderPaymentEndpoint(req: Request, res: Response) {
  try {
    const schema = z.object({
      storefrontId: z.number().int().positive(),
      saleId: z.number().int().positive(),
      valId: z.string().trim().min(4).max(255),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.issues[0]?.message ?? "Invalid verification data.",
      );
    }
    const result = await verifyOrderPayment({
      tranId: `ord-${parsed.data.saleId}`,
      storefrontId: parsed.data.storefrontId,
      valId: parsed.data.valId,
    });
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    sendSafeError(res, err, "Unable to verify the payment right now.");
  }
}

// ---------------------------------------------------------------------------
// Shopper accounts (optional per storefront)
// ---------------------------------------------------------------------------

const shopperCredentialsSchema = z.object({
  storefrontId: z.number().int().positive(),
  email: z.string().trim().email().max(255),
  password: z.string().min(8, "Use at least 8 characters.").max(200),
});

export async function shopperRegister(req: Request, res: Response) {
  try {
    const parsed = shopperCredentialsSchema
      .extend({
        fullName: z.string().trim().min(2).max(120),
        phone: z.string().trim().max(20).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.issues[0]?.message ?? "Invalid registration data.",
      );
    }
    const { token } = await registerShopper(parsed.data.storefrontId, {
      email: parsed.data.email,
      password: parsed.data.password,
      fullName: parsed.data.fullName,
      phone: parsed.data.phone,
    });
    res.status(201).json({
      success: true,
      message: "Account created.",
      data: { token },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to create the account right now.");
  }
}

export async function shopperLogin(req: Request, res: Response) {
  try {
    const parsed = shopperCredentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.issues[0]?.message ?? "Enter your email and password.",
      );
    }
    const { token } = await loginShopper(parsed.data.storefrontId, {
      email: parsed.data.email,
      password: parsed.data.password,
    });
    res.status(200).json({
      success: true,
      message: "Signed in.",
      data: { token },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to sign in right now.");
  }
}

/** Shopper profile + order history (bearer token in Authorization header). */
export async function shopperMe(req: Request, res: Response) {
  try {
    const storefrontId = parseId(String(req.query.storefrontId ?? ""), "storefront ID");
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const shopper = await resolveShopper(storefrontId, token);
    if (!shopper) {
      throw new BadRequestError("Not signed in.");
    }
    const orders = await listShopperOrders(storefrontId, shopper.id);
    res.status(200).json({
      success: true,
      data: {
        shopper: {
          id: shopper.id,
          email: shopper.email,
          fullName: shopper.fullName,
          phone: shopper.phone,
        },
        orders,
      },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the account right now.");
  }
}
