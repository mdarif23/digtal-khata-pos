export const modules = {
  "point-of-sale": ["Point of sale", "বিক্রয় কেন্দ্র"],
  inventory: ["Inventory", "স্টক"],
  products: ["Products & variants", "পণ্য ও ভ্যারিয়েন্ট"],
  purchases: ["Purchasing", "ক্রয়"],
  suppliers: ["Suppliers", "সরবরাহকারী"],
  customers: ["Customers", "ক্রেতা"],
  "due-management": ["Customer dues", "বাকি হিসাব"],
  expenses: ["Expenses", "খরচ"],
  finance: ["Finance", "আর্থিক হিসাব"],
  reports: ["Reports", "রিপোর্ট"],
  "online-orders": ["Online orders", "অনলাইন অর্ডার"],
  "multi-location": ["Multiple locations", "একাধিক শাখা"],
  staff: ["Staff & roles", "কর্মী ও অনুমতি"],
  barcode: ["Barcodes", "বারকোড"],
  receipts: ["Receipts", "রসিদ"],
  integrations: ["Integrations", "সংযোগ"],
};
export const shops = {
  grocery: ["Grocery", "মুদি দোকান"],
  clothing: ["Clothing", "পোশাক"],
  electronics: ["Electronics", "ইলেকট্রনিকস"],
  cosmetics: ["Cosmetics", "প্রসাধনী"],
  wholesale: ["Wholesale", "পাইকারি"],
  stationery: ["Stationery", "স্টেশনারি"],
  "online-business": ["Online business", "অনলাইন ব্যবসা"],
  "physical-and-online": ["Shop + online", "দোকান ও অনলাইন"],
  "multi-branch": ["Multiple branches", "একাধিক শাখা"],
};
export const guides = {
  demo: ["Product demo", "ডেমো"],
  "getting-started": ["Getting started", "শুরু করুন"],
  help: ["Help center", "সহায়তা"],
  tutorials: ["Tutorials", "ব্যবহারবিধি"],
  hardware: ["Hardware guide", "যন্ত্রপাতি"],
  migration: ["Moving to ezPos", "তথ্য স্থানান্তর"],
  faq: ["FAQ", "প্রশ্নোত্তর"],
  developers: ["Developers", "ডেভেলপার"],
  blog: ["Blog", "ব্লগ"],
};
export const company = {
  about: ["About ezPos", "আমাদের সম্পর্কে"],
  contact: ["Contact", "যোগাযোগ"],
  security: ["Security", "নিরাপত্তা"],
  "contact-sales": ["Contact sales", "বিক্রয় দলের সঙ্গে কথা বলুন"],
};
export function links(bn: boolean) {
  const list = (items: Record<string, string[]>, base = "") =>
    Object.entries(items).map(([key, n]) => ({
      href: (key === "integrations" ? "" : base) + "/" + key,
      name: n[+bn],
    }));
  return [
    {
      label: bn ? "পণ্য" : "Product",
      items: [
        ...list({ features: ["All features", "সব সুবিধা"] }),
        ...list(modules, "/features"),
      ],
    },
    {
      label: bn ? "ব্যবসার ধরন" : "Solutions",
      items: [
        ...list({ industries: ["All industries", "সব ব্যবসা"] }),
        ...list(shops, "/industries"),
      ],
    },
    {
      label: bn ? "মূল্য তালিকা" : "Pricing",
      items: list({ pricing: ["Pricing", "মূল্য তালিকা"] }),
    },
    { label: bn ? "গাইড" : "Resources", items: list(guides) },
    { label: bn ? "কোম্পানি" : "Company", items: list(company) },
  ];
}
