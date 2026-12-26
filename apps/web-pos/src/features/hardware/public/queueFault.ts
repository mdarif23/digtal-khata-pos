import { getStoredLanguage } from "@/i18n/language";

// Only translate known bridge codes. Driver details do not belong in checkout.
export function queueFaultMessage(queue: unknown): string | undefined {
  const bn = getStoredLanguage() === "bn";
  switch (queue) {
    case "paper_out": return bn ? "কাগজ শেষ। নতুন রোল লাগিয়ে ঢাকনা বন্ধ করুন।" : "Out of paper. Reload the roll and close the cover.";
    case "jammed": return bn ? "আটকে থাকা কাগজ সরান।" : "Clear the paper jam.";
    case "offline": return bn ? "প্রিন্টারের পাওয়ার ও সংযোগ দেখুন।" : "Check printer power and connection.";
    case "attention": return bn ? "কাগজ, ঢাকনা ও সতর্কবাতি দেখুন।" : "Check the paper, cover and warning light.";
    case "missing": return bn ? "নির্ধারিত প্রিন্টারটি পাওয়া যায়নি।" : "The assigned printer was not found.";
    case "unavailable":
    case "unknown": return bn ? "প্রিন্টারের অবস্থা যাচাই করা যায়নি।" : "Printer readiness could not be verified.";
    default: return undefined;
  }
}
