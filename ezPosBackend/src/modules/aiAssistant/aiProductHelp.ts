import { z } from "zod";
import { hasPermission } from "../../middleware/permissions.js";

// Version these entries when the corresponding POS workflow changes.
const topics = {
  product: { match: /(?:create|add) (?:a )?product/, permission: "products.create", href: "/product/addproduct",
    title: "Create a product", steps: ["Open Add Product.", "Enter the product details and configure its variants and selling prices.", "Review the details and save the product."] },
  purchase: { match: /(?:create|add|record) (?:a )?purchase$/, permission: "purchases.create", href: "/purchases",
    title: "Record a purchase", steps: ["Open Purchases and select the supplier.", "Add the purchased variants, quantities and unit costs.", "Review the totals and payment details before saving."] },
  transfers: { match: /(?:transfer|move) stock/, permission: "inventory.transfer", href: "/transfers",
    title: "Transfer stock", steps: ["Open Stock Transfers and start a transfer draft.", "Select the source and destination, then add quantities for the variants.", "Follow your approval and dispatch workflow. Receive the stock at the destination after it arrives."] },
  prices: { match: /(?:change|update) (?:product )?prices?/, permission: "pricing.product.manage", href: "/pricing/products",
    title: "Change product prices", steps: ["Open Product Pricing and select the relevant product or variant.", "Review its minimum price and cost-based guidance when available.", "Preview the change before applying it."] },
  roles: { match: /(?:configure|manage|change) (?:employee |staff )?(?:permissions|roles)/, permission: "roles.view", href: "/roles",
    title: "Manage employee permissions", steps: ["Open Roles to inspect existing permission sets.", "With role-management access, edit an eligible role and save its permissions.", "Assign roles and location access from the business user settings."] },
} as const;

export const helpTopicSchema = z.enum(["product", "purchase", "transfers", "prices", "roles"]);
export type HelpTopic = z.infer<typeof helpTopicSchema>;
const bangla = {
  product: { match: /পণ্য (?:যোগ|তৈরি)/, title: "পণ্য যোগ করুন", steps: ["পণ্য যোগ করার পৃষ্ঠা খুলুন।", "পণ্যের বিবরণ, ভ্যারিয়েন্ট ও বিক্রয়মূল্য দিন।", "বিবরণ যাচাই করে সংরক্ষণ করুন।"] },
  purchase: { match: /ক্রয় (?:যোগ|তৈরি|লিখব)|কেনাকাটা (?:যোগ|লিখব)/, title: "ক্রয় নথিভুক্ত করুন", steps: ["ক্রয় পৃষ্ঠা খুলে সরবরাহকারী বেছে নিন।", "ক্রয় করা পণ্য, পরিমাণ ও একক মূল্য যোগ করুন।", "মোট ও পরিশোধের তথ্য যাচাই করে সংরক্ষণ করুন।"] },
  transfers: { match: /(?:স্টক|মজুত) স্থানান্তর/, title: "মজুত স্থানান্তর করুন", steps: ["মজুত স্থানান্তর পৃষ্ঠায় নতুন খসড়া খুলুন।", "উৎস ও গন্তব্য বেছে নিয়ে পণ্য ও পরিমাণ দিন।", "অনুমোদন ও প্রেরণের ধাপ অনুসরণ করুন। পণ্য পৌঁছালে গন্তব্যে গ্রহণ করুন।"] },
  prices: { match: /(?:দাম|মূল্য) (?:বদল|পরিবর্তন)/, title: "পণ্যের দাম পরিবর্তন করুন", steps: ["পণ্যের মূল্য নির্ধারণ পৃষ্ঠা খুলে পণ্য বা ভ্যারিয়েন্ট বেছে নিন।", "ন্যূনতম দাম ও উপলভ্য খরচের তথ্য দেখুন।", "দাম প্রয়োগের আগে প্রিভিউ দেখুন।"] },
  roles: { match: /কর্মী(?:র|দের) অনুমতি/, title: "কর্মীর অনুমতি পরিচালনা করুন", steps: ["ভূমিকা পৃষ্ঠায় বর্তমান অনুমতিগুলো দেখুন।", "প্রয়োজনীয় অধিকার থাকলে ভূমিকার অনুমতি সম্পাদনা করে সংরক্ষণ করুন।", "ব্যবহারকারী সেটিংস থেকে ভূমিকা ও লোকেশন নির্ধারণ করুন।"] },
} as const;

export function findHelpTopic(question: string): HelpTopic | undefined {
  const text = question.normalize("NFC").trim();
  const match = /^how (?:do|can) (?:i|we) ([a-z ]{1,80})\??$/i.exec(text);
  if (match) return helpTopicSchema.options.find((key) => topics[key].match.test(match[1]!.toLowerCase()));
  if (text.length <= 100 && /কীভাবে|কিভাবে/.test(text)) return helpTopicSchema.options.find((key) => bangla[key].match.test(text));
}

export function readHelpTopic(key: HelpTopic, permissions: string[], inBangla = false) {
  const { permission, href } = topics[key];
  const { title, steps } = inBangla ? bangla[key] : topics[key];
  if (!hasPermission(permissions, permission)) return undefined;
  return { key, href, title, steps, version: 1 };
}
