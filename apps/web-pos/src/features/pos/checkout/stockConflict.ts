import { isAxiosError } from "axios";
import type { CartType } from "../types/cart.types.js";

// Only a definitive checkout rejection can release the payment dialog.
// A time-out or a missing endpoint must stay on its normal recovery path.
export function shortageMessage(error: unknown, cart: CartType[], bn: boolean) {
  if (!isAxiosError(error) || ![404,409].includes(error.response?.status ?? 0)) return;
  const body = error.response?.data;
  if (!body || typeof body !== "object") return;
  const legacy = !body.code && typeof body.message === "string" &&
    /^Insufficient stock for variant (\d+)\. Available: (-?\d+(?:\.\d+)?)$/.exec(body.message);
  const detail = body.code === "POS_STOCK_SHORTAGE" ? body.details :
    legacy ? {variantId: Number(legacy[1]), available: Number(legacy[2])} : null;
  if (!detail || !Number.isSafeInteger(detail.variantId) || detail.variantId < 1 ||
      !Number.isFinite(detail.available)) return;
  const line = cart.find(row => row.variants[0]?.id === detail.variantId);
  const name = line?.name || (bn ? "একটি পণ্য" : "An item");
  const qty = Math.max(0, detail.available);
  if (bn) return qty === 0
    ? name + " স্টকে নেই। পণ্যটি ঝুড়ি থেকে সরান।"
    : name + " অবশিষ্ট " + qty + " বেস ইউনিট। পরিমাণ কমান।";
  return qty === 0 ? name + " is out of stock. Remove it from the basket."
    : name + " has " + qty + " base units left. Reduce the quantity.";
}
