import { Text, View } from "react-native";
import { reversalLines, selectReversalLine, type TradeForm } from "@ezpos/pos-core";
import { ui, Button, Field } from "../ui";
import { ReversalOptions, reviewNotice } from "../ReversalOptions";
import type { TradeState } from "./useTrade";

type Props = {
  state: TradeState;
  form: TradeForm;
  busy: boolean;
};
export function ReversalEntry({ state, form, busy }: Props) {
  const { t, invoice, search, chooseInvoice, original, lookup, revise, enhanced, preview, patch, checkExchange, ready } = state;
  const {available,selected,restock,rows,next,editQuantity,toggle,serialChoices} = reversalLines(original,form);
  const review = enhanced && original && form && reviewNotice(original, form.action, t);
  const button = (title: string, onPress: () => void, quiet = false) => (
    <Button
      key={title}
      title={title}
      disabled={busy}
      onPress={onPress}
      quiet={quiet}
    />
  );
  return (
    <>
      <Field
        label={t("Original invoice", "মূল চালান")}
        value={invoice}
        editable={!busy}
        maxLength={50}
        onChangeText={(v) => {
          search(v);
          chooseInvoice(form.action);
        }}
      />
      {button(
        t("Find sale", "বিক্রয় খুঁজুন"),
        () => lookup(form.action),
        true,
      )}
      {original ? (
        <>
          <Text style={ui.heading}>
            {original.invoice} · {original.total.toFixed(2)} ·{" "}
            {t("Due", "বাকি")} {original.due.toFixed(2)}
          </Text>
          {original.review === "delivery" && (
            <Text style={ui.detail}>
              {t("Delivery", "ডেলিভারি")} · {original.fulfillmentStatus?.replaceAll("_", " ") ?? t("Check status", "অবস্থা যাচাই করুন")}
              {original.deliveryFee != null && " · " + t("Fee", "ফি") + " " + original.deliveryFee.toFixed(2)}
            </Text>
          )}
          {review && <Text style={ui.error}>{review}</Text>}
        </>
      ) : null}
      {original && !review ? (
        <>
          {rows.map(row => button(
            t("Remove","বাদ দিন")+" · "+row.name+" #"+row.id+" × "+row.quantity+" "+(row.unit||t("base units","মূল একক")),
            () => revise(row.remove), true,
          ))}
          {form.action !== "void"
            ? available
                .map((l) =>
                  button(
                    (l.saleItemId === form.line ? "✓ " : "") +
                      l.name +
                      " · " +
                      (l.sku ?? "") +
                      " × " +
                      l.remaining + (l.baseUnit ? " "+l.baseUnit : "") +
                      (l.packFactor ? " · "+(l.packUnit||t("Pack","প্যাকেট"))+" × "+l.packFactor : "") +
                      " #" +
                      l.saleItemId,
                    () => revise(selectReversalLine(form.action,l)),
                    form.line !== l.saleItemId,
                  ),
                )
            : null}
          {toggle && button(form.partial
            ? t("Exchange whole line","সম্পূর্ণ লাইন বদল করুন")
            : t("Exchange part of this line","এই লাইনের কিছু অংশ বদল করুন"),
            ()=>revise(toggle),true)}
          {editQuantity ? (
            <>
              {selected?.packFactor && selected.remaining>=selected.packFactor && button(
                form.byPack?t("Use base units","মূল একক ব্যবহার করুন"):
                  t("Use whole packages","পুরো প্যাকেটে ফেরত")+" × "+selected.packFactor,
                ()=>revise({byPack:!form.byPack,quantity:"",serialIds:[]}),true)}
              <Field
                label={form.byPack?t("Whole packages to return","ফেরতের পুরো প্যাকেট"):
                  selected?.weighted?t("Weight to return (up to 3 decimals)","ফেরতের ওজন (দশমিকের পর ৩ ঘর)"):
                  t("Base units to return", "ফেরতের একক")}
                editable={!!selected && !busy}
                value={form.quantity}
                keyboardType={selected?.weighted?"decimal-pad":"numeric"}
                onChangeText={(quantity) => revise({ quantity, serialIds:[] })}
              />
              {restock && <Text style={ui.detail}>{t("Return quantity","ফেরতের পরিমাণ")} · {restock.quantity} {selected?.baseUnit||t("base units","মূল একক")}</Text>}
              {serialChoices && restock && <>
                <Text style={ui.label}>{t("Returned serials","ফেরত সিরিয়াল")} · {form.serialIds?.length??0}/{restock.quantity}</Text>
                <View style={ui.wrap}>{serialChoices.map(s=>
                  <Button key={s.id} title={(s.checked?"✓ ":"")+s.code} disabled={busy}
                    quiet={!s.checked} onPress={()=>revise(s.change)}/>)}</View>
              </>}
            </>
          ) : null}
          {next && button(t("Add another line","আরেকটি লাইন যোগ করুন"),()=>revise(next),true)}
          {enhanced && form.action !== "void" && (
            <ReversalOptions t={t} form={form} original={original} preview={preview}
              busy={busy} patch={patch} revise={revise} check={checkExchange} />
          )}
          {!enhanced && form.action === "exchange" ? (
            <Field
              label={t(
                "Cash difference (+ collect, − pay)",
                "নগদ পার্থক্য (+ নিন, − দিন)",
              )}
              value={form.amount}
              editable={!busy}
              onChangeText={(amount) => patch({ amount, pin: "" })}
            />
          ) : null}
          {(!enhanced || form.action === "void") && <Text style={ui.detail}>
            {t(
              "Resalable stock only. Verify goods and cash with the original sale.",
              "বিক্রয়যোগ্য পণ্য ও নগদ মূল চালানের সাথে মিলিয়ে নিন।",
            )}
          </Text>}
          <Field
            label={t("Reason", "কারণ")}
            value={form.reason}
            maxLength={180}
            editable={!busy}
            onChangeText={(reason) => patch({ reason, pin: "" })}
          />
          {ready && <Field
            label={t("Your manager PIN", "ম্যানেজার পিন")}
            value={form.pin}
            editable={!busy}
            secureTextEntry
            keyboardType="number-pad"
            maxLength={8}
            onChangeText={(pin) => patch({ pin })}
          />}
        </>
      ) : null}
    </>
  );
}
