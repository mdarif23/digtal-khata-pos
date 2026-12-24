import { useEffect, useReducer, useState } from "react";
import { View, Text } from "react-native";
import {
  OfficePanel,
  officeActions,
  officeSections,
  type OfficeClient,
} from "@ezpos/pos-core";
import { ui, Button, Field } from "./ui";

const labels: Record<string, string> = {
  "Daily totals": "দৈনিক হিসাব",
  Expenses: "খরচ",
  "Posted journal": "জার্নাল",
  Commissions: "কমিশন",
  Loyalty: "লয়্যালটি",
  Warranties: "ওয়ারেন্টি",
  "Online orders": "অনলাইন অর্ডার",
  "Low stock": "কম মজুত",
  "Record unpaid expense": "বকেয়া খরচ লিখুন",
  "Start processing": "প্রক্রিয়া শুরু করুন",
  "Record package": "প্যাকেট লিখুন",
  "Mark ready to ship": "পাঠানোর জন্য প্রস্তুত",
  "Record dispatch": "প্রেরণ লিখুন",
  "Expense title": "খরচের নাম",
  Amount: "পরিমাণ",
  Category: "বিভাগ",
  Uncategorized: "বিভাগ নেই",
  "Package type": "প্যাকেটের ধরন",
  Courier: "কুরিয়ার",
  "Tracking number": "ট্র্যাকিং নম্বর",
  Invoices: "চালান",
  "Gross sales": "মোট বিক্রি",
  Refunds: "ফেরত",
  Discounts: "ছাড়",
  "Net sales": "নিট বিক্রি",
  "Cash difference": "নগদ পার্থক্য",
  "Closed drawers · expected": "বন্ধ ড্রয়ারে প্রত্যাশিত নগদ",
  "Closed drawers · counted": "বন্ধ ড্রয়ারে গণনা করা নগদ",
  "Stock now · base units": "বর্তমান মজুত",
  "Customer dues now": "গ্রাহকের বাকি",
  "Supplier dues now": "সরবরাহকারীর বাকি",
};
export function Office({
  api,
  back,
  bn,
}: {
  api: OfficeClient;
  back: () => void;
  bn: boolean;
}) {
  const [, update] = useReducer((n) => n + 1, 0);
  const [m] = useState(() => new OfficePanel(api, update));
  const { busy, error, section, menu, draft, history, review, page } = m;
  const t = (s: string, b?: string) => (bn ? (b ?? labels[s] ?? s) : s);
  useEffect(() => {
    void m.open();
  }, [m]);
  const button = (
    title: string,
    fn: () => void,
    quiet = false,
    key = title,
  ) => (
    <Button
      key={key}
      disabled={busy}
      title={title}
      onPress={fn}
      quiet={quiet}
    />
  );
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.heading}>
        {t("Reports and orders", "রিপোর্ট ও অর্ডার")}
      </Text>
      {menu && (
        <Text style={ui.detail}>
          {menu.currency} · {page?.day ?? menu.today}
        </Text>
      )}
      {error ? <Text style={ui.error}>{error}</Text> : null}
      {history.pending ? (
        button(
          t("Check previous expense or order", "আগের খরচ বা অর্ডার যাচাই করুন"),
          () => void m.recover(),
        )
      ) : (
        <>
          {history.last && !draft ? (
            <Text style={ui.detail}>
              {t("Last result", "শেষ ফলাফল")} · {m.result}
            </Text>
          ) : null}
          {draft ? (
            <View style={ui.card}>
              <Text style={ui.heading}>{t(officeActions[draft.action])}</Text>
              {draft.row ? (
                <>
                  <Text style={ui.label}>{draft.row.title}</Text>
                  <Text style={ui.detail}>{draft.row.detail}</Text>
                </>
              ) : (
                <Text style={ui.detail}>
                  {t(
                    "Record a bill for today. No money leaves the drawer.",
                    "আজকের বিল লিখুন। ড্রয়ার থেকে টাকা কাটা হবে না।",
                  )}
                </Text>
              )}
              {m.fields.map((f) =>
                review ? (
                  <Text style={ui.label} key={f.key}>
                    {t(f.label)} · {t(m.value(f))}
                  </Text>
                ) : f.options ? (
                  <View key={f.key} style={{ gap: 8 }}>
                    <Text style={ui.label}>{t(f.label)}</Text>
                    <View style={ui.wrap}>
                      {f.options.map(({ id, name }) =>
                        button(
                          t(name),
                          () => m.change(f.key, id),
                          (m.values[f.key] ?? "") !== id,
                          id,
                        ),
                      )}
                    </View>
                  </View>
                ) : (
                  <Field
                    key={f.key}
                    label={t(f.label)}
                    value={m.values[f.key] ?? ""}
                    maxLength={80}
                    editable={!busy}
                    autoCapitalize="none"
                    keyboardType={
                      f.key === "amount" ? "decimal-pad" : "default"
                    }
                    onChangeText={(v) => m.change(f.key, v)}
                  />
                ),
              )}
              {button(
                review
                  ? t("Confirm", "নিশ্চিত করুন") +
                      " · " +
                      t(officeActions[draft.action])
                  : t("Review draft", "খসড়া দেখুন"),
                () => void m.confirm(),
              )}
              {button(
                review ? t("Edit", "সম্পাদনা") : t("Back", "ফিরুন"),
                () => (review ? m.edit() : m.start()),
                true,
              )}
            </View>
          ) : (
            <>
              <View style={ui.wrap}>
                {menu?.sections.map((s) =>
                  button(
                    t(officeSections[s]),
                    () => void m.select(s),
                    s !== section,
                  ),
                )}
              </View>
              {section === "day" ? (
                <>
                  <View style={ui.wrap}>
                    {button(
                      t("Today", "আজ"),
                      () => void m.select("day", "today"),
                      m.period !== "today",
                    )}
                    {button(
                      t("Yesterday", "গতকাল"),
                      () => void m.select("day", "yesterday"),
                      m.period !== "yesterday",
                    )}
                    {button(
                      t("Refresh", "হালনাগাদ"),
                      () => void m.find(),
                      true,
                    )}
                  </View>
                  <View style={ui.wrap}>
                    {page?.metrics?.map((metric) => (
                      <View
                        key={metric.label}
                        style={[ui.card, { flexGrow: 1, flexBasis: "44%" }]}
                      >
                        <Text style={ui.label}>{t(metric.label)}</Text>
                        <Text style={ui.heading}>
                          {metric.unit === "money"
                            ? metric.value.toFixed(2)
                            : metric.value}
                        </Text>
                      </View>
                    ))}
                  </View>
                </>
              ) : section ? (
                <>
                  {section === "expenses" &&
                    menu?.expense &&
                    button(t(officeActions.expense), () => m.start("expense"))}
                  <Field
                    label={
                      t("Search", "খুঁজুন") + " · " + t(officeSections[section])
                    }
                    value={m.query}
                    editable={!busy}
                    maxLength={80}
                    onChangeText={(q) => m.search(q)}
                  />
                  {button(t("Find", "অনুসন্ধান করুন"), () => void m.find())}
                  {page?.rows.length === 0 ? (
                    <Text style={ui.detail}>
                      {t("No matches", "কিছু পাওয়া যায়নি")}
                    </Text>
                  ) : null}
                  {page?.rows.slice(0, 25).map((row) => (
                    <View key={row.id} style={ui.card}>
                      <Text style={ui.label}>{row.title}</Text>
                      <Text style={ui.detail}>{row.detail}</Text>
                      {row.actions?.map((action) =>
                        button(
                          t(officeActions[action]),
                          () => m.start(action, row),
                          true,
                        ),
                      )}
                    </View>
                  ))}
                  {page && page.rows.length > 25
                    ? button(
                        t("Next 25", "পরবর্তী ২৫"),
                        () => void m.find(page.rows[24]!.id),
                      )
                    : null}
                </>
              ) : !busy ? (
                <Text style={ui.detail}>
                  {t("No reports available.", "কোনো রিপোর্ট নেই।")}
                </Text>
              ) : null}
            </>
          )}
        </>
      )}
      {button(t("Back to register", "রেজিস্টারে ফিরুন"), back, true)}
    </View>
  );
}
