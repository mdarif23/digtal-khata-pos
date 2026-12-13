import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { queueAndSend } from "../../services/comms.js";

const labels: Record<string, [string, string]> = {
  confirmed: ["Order confirmed", "অর্ডার নিশ্চিত হয়েছে"],
  ready_for_pickup: [
    "Ready for pickup. Check order tracking for your code",
    "সংগ্রহের জন্য প্রস্তুত। ট্র্যাকিং থেকে কোড দেখুন",
  ],
  picked_up: ["Collected", "সংগ্রহ করা হয়েছে"],
  shipped: ["Shipped", "পাঠানো হয়েছে"],
  delivered: ["Delivered", "ডেলিভারি হয়েছে"],
  delivery_failed: ["Delivery attempt failed. Contact the store", "ডেলিভারি হয়নি। দোকানে যোগাযোগ করুন"],
  cancelled: ["Cancelled", "বাতিল হয়েছে"],
  refund: [
    "Return or refund recorded. Check settlement with the store",
    "ফেরত নথিভুক্ত হয়েছে। টাকা ফেরতের অবস্থা দোকানে যাচাই করুন",
  ],
  payment_recorded: ["Payment recorded", "পেমেন্ট নথিভুক্ত হয়েছে"],
  payment_succeeded: ["Payment successful", "পেমেন্ট সফল"],
  payment_failed: ["Payment failed", "পেমেন্ট ব্যর্থ"],
  payment_cancelled: ["Payment cancelled", "পেমেন্ট বাতিল"],
};
// The event trigger and the unique comm_messages entity key protect concurrent sweeps.
export async function sendStorefrontNotices() {
  const pending = await db.execute<{
    id: number;
    business_id: number;
    customer_id: number | null;
    channel: "sms" | "email" | "whatsapp";
    kind: string;
    locale: string;
    shipping_email: string | null;
    shipping_phone: string | null;
    invoice_number: string;
  }>(sql`
 select n.*,s.customer_id,s.shipping_email,s.shipping_phone,s.invoice_number from storefront_notices n
 join sales s on s.id=n.sale_id and s.business_id=n.business_id
 where n.handled_at is null and n.attempts<4 order by n.id limit 75`);
  for (const row of pending.rows) {
    const recipient = row.channel === "email" ? row.shipping_email : row.shipping_phone;
    let outcome = "missing_recipient";
    try {
      if (recipient) {
        const msg = await queueAndSend({
          businessId: row.business_id,
          customerId: row.customer_id,
          recipient:row.channel==="whatsapp"&&recipient.startsWith("01")?"88"+recipient:recipient,
          channel: row.channel,
          messageClass: "transactional",
          templateKey: "order_" + row.kind,
          entityType: "storefront_notice",
          entityId: row.id,
          variables: {},
          serviceBody: row.invoice_number + " · " + labels[row.kind]![row.locale === "bn" ? 1 : 0],
        });
        outcome = msg.reason ?? msg.status;
      }
      await db.execute(
        sql`update storefront_notices set handled_at=now(),outcome=${outcome} where id=${row.id} and handled_at is null`,
      );
    } catch {
      await db.execute(
        sql`update storefront_notices set attempts=attempts+1,outcome='queue_error' where id=${row.id} and handled_at is null`,
      );
    }
  }
  return pending.rows.length;
}
