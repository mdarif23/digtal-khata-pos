import edition from "../../../public/documentation/manifest.json";

const chapters = {
  mode: ["Choose a business mode", "Business modes"],
  payment: ["Take payment with SSLCommerz", "Online payments"],
  branch: ["Ship from several branches", "Stock and fulfillment"],
  sync: ["Investigate a mismatch", "Sync troubleshooting"],
  nightly: ["Read the daily checks", "Reconciliation"],
  keys: ["Choose permissions", "API permissions"],
};

export function GuideHelp({ topic }: { topic: keyof typeof chapters }) {
  const [chapter, label] = chapters[topic];
  const entry = edition.index.find((t) => t.title === chapter);
  return (
    <a
      lang="en"
      target="_blank"
      rel="noopener"
      className="inline-flex min-h-11 items-center text-sm font-medium text-indigo-800 underline underline-offset-4"
      href={
        entry
          ? "/documentation/" + edition.version + "/ezpos-complete-guide.pdf#page=" + entry.page
          : "/developers#library"
      }
    >
      {label} · PDF
    </a>
  );
}
