import { Allowances } from "../Allowances";
import { Text, View } from "react-native";
import { ui } from "../ui";
import type { RegisterView } from "./view";

export function RegisterRecoveryPages({ model, button }: RegisterView) {
  const {
    api, summary, bn, refresh, t, scroll, busy, page, slots, setSlots, syncMessage,
    setSyncMessage, outstanding, state, rows, pending, shift, go, run, sync, confirmed, money,
  } = model;
  return (
    <>
      {(page === "sell" || page === "start") &&
      !rows.length &&
      (slots.length > 0 || (state?.offline && shift))
        ? button(
            t("Offline baskets", "অফলাইন ঝুড়ি") +
              " · " +
              outstanding +
              " " +
              t("pending", "বাকি"),
            () => go("offline"),
            true,
          )
        : null}
      {syncMessage && page === "offline" ? (
        <Text style={ui.detail}>{syncMessage}</Text>
      ) : null}
      {page === "offline" ? (
        <Allowances
          slots={slots}
          bn={bn}
          busy={busy}
          available={api.available}
          onSell={(key, cash) =>
            run(async () => {
              await api.offlineCash(key, cash);
              setSlots(api.slots());
              scroll.current?.scrollTo({ y: 0 });
              setSyncMessage("");
            })
          }
          onReturn={(key) =>
            run(async () => {
              api.surrender(key);
              await sync();
            })
          }
          onSync={() => run(sync)}
          back={() =>
            api.disconnected || !state
              ? refresh()
              : go(shift ? "sell" : "start")
          }
        />
      ) : null}
      {page === "recover" && pending ? (
        <View style={ui.card}>
          <Text style={ui.heading}>
            {t("Payment not confirmed", "পেমেন্ট নিশ্চিত হয়নি")}
          </Text>
          <Text selectable style={ui.detail}>
            {pending.key}
          </Text>
          <Text style={ui.heading}>
            {summary.currency} {money(pending.total)}
          </Text>
          <Text style={ui.detail}>
            {t(
              "Do not collect cash again. Check this payment on the original till.",
              "আবার টাকা নেবেন না। এই পেমেন্ট যাচাই করুন।",
            )}
          </Text>
          {button(t("Retry same payment", "একই পেমেন্ট যাচাই"), () =>
            run(async () => confirmed(await api.retry())),
          )}
        </View>
      ) : null}
    </>
  );
}
