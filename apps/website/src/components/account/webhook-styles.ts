const translated: Record<string, string> = {
  active: "সক্রিয়",
  paused: "বন্ধ",
  verifying: "যাচাই বাকি",
  archived: "আর্কাইভ",
  live: "লাইভ",
  test: "পরীক্ষা",
  failed: "ব্যর্থ",
  delivered: "পৌঁছেছে",
  pending: "অপেক্ষমাণ",
  cancelled: "বাতিল",
  sending: "পাঠানো হচ্ছে",
  retry: "পুনঃচেষ্টা",
  interrupted: "স্থগিত",
};
export const webhookLabel = (value: string, bn: boolean) => (bn ? (translated[value] ?? value) : value);
export const action =
  "inline-flex max-w-full min-h-10 items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 focus-visible:outline-2 disabled:opacity-50 disabled:cursor-not-allowed";
export const primary =
  "inline-flex max-w-full min-h-10 items-center justify-center gap-2 rounded-xl bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-800 focus-visible:outline-2 disabled:opacity-50 disabled:cursor-not-allowed";
export const panel =
  "min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5 [overflow-wrap:anywhere]";
export const input =
  "block max-w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm";
