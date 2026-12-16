import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type {
  InvoiceDue,
  RegisterStatus,
  RegisterWrite,
  RegisterHistory,
} from "@ezpos/pos-core";
import type { registerOperations } from "../platform/registerOperations";
import { Button, Field, ui } from "./ui";
import { Pad } from "./Pad";

export function RegisterActions({
  api,
  history,
  bn,
  busy,
  back,
  run,
}: {
  api: ReturnType<typeof registerOperations>;
  history: RegisterHistory;
  bn: boolean;
  busy: boolean;
  back: () => void;
  run: (work: () => Promise<void>) => Promise<void>;
}) {
  const t = (en: string, b: string) => (bn ? b : en);
  const [status, show] = useState<RegisterStatus>();
  const [action, set] = useState<
    "cash_in" | "cash_out" | "customer" | "collect"
  >();
  const [text, type] = useState(""),
    [phone, enter] = useState(""),
    [amount, pad] = useState("");
  const [list, found] = useState<InvoiceDue[]>(),
    [invoice, select] = useState<InvoiceDue>();
  const [done, finish] = useState(false);
  const titles = {
    open: t("Open shift", "শিফট খোলা"),
    close: t("Close shift", "শিফট বন্ধ"),
    cash_in: t("Cash in", "নগদ জমা"),
    cash_out: t("Cash out", "নগদ খরচ"),
    customer: t("New customer", "নতুন গ্রাহক"),
    collect: t("Collect due", "বাকি আদায়"),
    cancelled: t("Not recorded", "রেকর্ড হয়নি"),
  };
  const money = (n: number) => n.toFixed(2);
  const { pending, last } = history;
  const shift = status?.shift;
  const refresh = () => run(async () => show(await api.status()));
  useEffect(() => {
    if (!pending) void refresh();
  }, []);
  const button = (
    title: string,
    onPress: () => void,
    disabled = false,
    quiet = false,
  ) => (
    <Button
      title={title}
      onPress={onPress}
      disabled={busy || disabled}
      quiet={quiet}
    />
  );
  const number = Number(amount);
  function submit() {
    if (!shift || !action) return;
    const shiftId = shift.id;
    let cmd: RegisterWrite;
    if (action === "customer")
      cmd = { action, name: text.trim(), phone: phone.trim(), shiftId };
    else if (action === "collect") {
      if (!invoice) return;
      cmd = {
        action,
        shiftId,
        saleId: invoice.saleId,
        customerId: invoice.customerId,
        balance: invoice.balance,
        amount: number,
      };
    } else cmd = { action, note: text.trim(), amount: number, shiftId };
    void run(async () => {
      await api.write(cmd);
      finish(true);
      set(undefined);
    });
  }
  const valid =
    action === "customer"
      ? !!text.trim() && /^\+?\d{7,18}$/.test(phone.trim())
      : /^\d{1,8}(\.\d{0,2})?$/.test(amount) &&
        number > 0 &&
        (action === "collect"
          ? !!invoice && number <= invoice.balance
          : !!text.trim());
  if (pending)
    return (
      <View style={ui.card}>
        <Text style={ui.heading}>
          {titles[pending.action]} ·{" "}
          {t("Confirmation pending", "নিশ্চিতকরণ বাকি")}
        </Text>
        <Text style={ui.detail}>
          {t(
            "Do not move cash again. Check the original request.",
            "আবার টাকা লেনদেন করবেন না। আগের অনুরোধ যাচাই করুন।",
          )}
        </Text>
        <Text selectable style={ui.detail}>
          {pending.key}
        </Text>
        {button(t("Check original operation", "আগের অনুরোধ যাচাই করুন"), () =>
          run(async () => {
            await api.recover();
            finish(true);
          }),
        )}
      </View>
    );
  return (
    <>
      <Text style={ui.title}>
        {action ? titles[action] : t("Cash and customers", "নগদ ও গ্রাহক")}
      </Text>
      {!action && last ? (
        <View style={ui.card}>
          <Text style={ui.label}>
            {t("Last register action", "সর্বশেষ কাজ")}
          </Text>
          <Text style={ui.heading}>
            {titles[last.action]}{" "}
            {last.amount != null ? money(last.amount) : ""}
          </Text>
          {last.customerId ? (
            <Text style={ui.label}>
              {t("Customer", "গ্রাহক")} #{last.customerId}
            </Text>
          ) : null}
          {last.invoice ? (
            <Text style={ui.label}>
              {last.invoice} · {t("Remaining", "বাকি")} {money(last.remaining!)}
            </Text>
          ) : null}
          {last.difference != null ? (
            <Text style={ui.label}>
              {t("Difference", "পার্থক্য")} {money(last.difference)}
            </Text>
          ) : null}
          <Text selectable style={ui.detail}>
            {last.key}
          </Text>
        </View>
      ) : null}
      {!done && status && shift && !action ? (
        <View style={ui.card}>
          <Text style={ui.heading}>
            {shift.registerName} · #{shift.id}
          </Text>
          {shift.expectedCash !== null ? (
            <Text style={ui.label}>
              {t("Expected cash", "প্রত্যাশিত নগদ")} {money(shift.expectedCash)}
            </Text>
          ) : null}
          {status.approval ? (
            <Text style={ui.detail}>
              {t(
                "Use the web register for manager approval.",
                "ব্যবস্থাপকের অনুমতির জন্য ওয়েব রেজিস্টার ব্যবহার করুন।",
              )}
            </Text>
          ) : null}
          {status.rights.cash ? (
            <>
              {button(titles.cash_in, () => set("cash_in"))}
              {button(titles.cash_out, () => set("cash_out"))}
            </>
          ) : null}
          {status.rights.customer
            ? button(titles.customer, () => set("customer"))
            : null}
          {status.rights.collect
            ? button(titles.collect, () => set("collect"))
            : null}
        </View>
      ) : null}
      {action === "collect" && !invoice ? (
        <View style={ui.card}>
          <Field
            label={t("Invoice, name or phone", "ইনভয়েস, নাম বা ফোন")}
            maxLength={90}
            value={text}
            onChangeText={(v) => {
              type(v);
              found(undefined);
            }}
          />
          {button(
            t("Find invoices", "ইনভয়েস খুঁজুন"),
            () => run(async () => found(await api.invoices(text.trim()))),
            text.trim().length < 2,
          )}
          {list?.length === 0 ? (
            <Text style={ui.detail}>
              {t("No outstanding invoice here.", "এই শাখায় বাকি নেই।")}
            </Text>
          ) : null}
          {list?.map((i) => (
            <Button
              key={i.saleId}
              disabled={busy}
              title={
                i.invoice +
                " · " +
                i.name +
                " · " +
                (i.suffix ?? "") +
                " · " +
                money(i.balance)
              }
              onPress={() => select(i)}
            />
          ))}
        </View>
      ) : action ? (
        <View style={ui.card}>
          {invoice ? (
            <>
              <Text style={ui.label}>
                {invoice.invoice} · {invoice.name} · {money(invoice.balance)}
              </Text>
              <Text style={ui.detail}>
                {t("Exact cash only. Remaining", "শুধু সমপরিমাণ নগদ। বাকি")}{" "}
                {money(invoice.balance - number)}
              </Text>
            </>
          ) : null}
          {action !== "collect" ? (
            <Field
              label={
                action === "customer"
                  ? t("Customer name", "গ্রাহকের নাম")
                  : t("Reason", "কারণ")
              }
              value={text}
              maxLength={120}
              onChangeText={type}
            />
          ) : null}
          {action === "customer" ? (
            <Field
              label={t("Phone", "ফোন")}
              keyboardType="phone-pad"
              maxLength={19}
              value={phone}
              onChangeText={enter}
            />
          ) : (
            <>
              <Text style={ui.label}>{t("Amount", "পরিমাণ")}</Text>
              <Pad value={amount} setValue={pad} />
            </>
          )}
          {button(
            t("Confirm", "নিশ্চিত করুন") + " · " + titles[action],
            submit,
            !valid,
          )}
        </View>
      ) : null}
      {button(t("Return to register", "রেজিস্টারে ফিরুন"), back, false, true)}
    </>
  );
}
