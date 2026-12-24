// Dedicated Expo Go test entry. Never import it from the shipping app.
// Two cold launches in an isolated emulator, with the same fixture ID.
// Keep the live connection reachable until the test runner stops this process.
let interrupted: SQLite.SQLiteDatabase | undefined;
import { registerRootComponent } from "expo";
import * as SQLite from "expo-sqlite";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { allowances, reconcile } from "../src/platform/allowances";

const url = "http://10.0.2.2:15482";
function check(ok: unknown) {
  if (!ok) throw Error("Recovery assertion failed");
}
async function run() {
  const { id, stage, ticket, request, payment, reboot } = await (
    await fetch(url + "/step")
  ).json();
  check(/^[a-f0-9]{16}$/.test(id));
  const live = "qa-" + id + "-live.db";
  const file = reboot ? live : "qa-" + id + "-copy.db";
  const key = request.key;
  const start = performance.now();
  const scope = "qa";
  if (stage === "prepare") {
    const source = SQLite.openDatabaseSync(live);
    try {
      source.execSync("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      const ledger = allowances(source, scope, ticket.scope);
      ledger.begin(request);
      ledger.accept(ticket);
      const at = performance.now();
      ledger.sell(key, payment.cash, () => payment.at);
      const committed = performance.now();
      if (reboot) {
        check(
          source.getFirstSync<{ journal_mode: string }>("PRAGMA journal_mode")
            ?.journal_mode === "wal",
        );
        check(
          source.getFirstSync<{ synchronous: number }>("PRAGMA synchronous")
            ?.synchronous === 2,
        );
        check(ledger.list()[0]?.state === "pending");
        // Leave a conflicting allowance change uncommitted on the test database.
        // Recovery must retain the committed sale and discard this change.
        source.execSync("BEGIN IMMEDIATE");
        const changed = source.runSync(
          "UPDATE android_budget SET remaining=1 WHERE op=? AND remaining=0",
          key,
        );
        check(changed.changes === 1);
        interrupted = source;
        return {
          stage,
          saleMs: committed - at,
          openTransaction: source.isInTransactionSync(),
        };
      }
      const copy = SQLite.openDatabaseSync(file);
      try {
        await SQLite.backupDatabaseAsync({
          sourceDatabase: source,
          destDatabase: copy,
        });
      } finally {
        copy.closeSync();
      }
      check(ledger.list()[0]?.state === "pending");
      return {
        stage,
        saleMs: committed - at,
        backupMs: performance.now() - committed,
      };
    } finally {
      if (interrupted !== source) source.closeSync();
    }
  }
  check(stage === "recover");
  const restored = SQLite.openDatabaseSync(file);
  try {
    check(
      restored.getFirstSync<{ integrity_check: string }>(
        "PRAGMA integrity_check",
      )?.integrity_check === "ok",
    );
    const size = restored.getFirstSync<{ bytes: number }>(
      "SELECT page_count*page_size AS bytes FROM pragma_page_count,pragma_page_size",
    )?.bytes;
    const ledger = allowances(restored, scope, ticket.scope);
    check(ledger.list().length === 1 && ledger.list()[0]?.state === "pending");
    check(
      restored.getFirstSync<{ remaining: number }>(
        "SELECT remaining FROM android_budget WHERE op=?",
        key,
      )?.remaining === 0,
    );
    check(allowances(restored, "different", "replacement").list().length === 0);
    let calls = 0;
    const recover = () =>
      reconcile(
        ledger,
        async () => {
          throw Error("Unexpected new grant");
        },
        async <T,>(path: string, input: unknown) => {
          calls++;
          check(path === "upload" || path === "resolve");
          const response = await fetch(url + "/" + path, {
            method: "POST",
            body: JSON.stringify(input),
          });
          check(response.ok);
          return (await response.json()) as T;
        },
        () => false,
      );
    await recover();
    await recover();
    check(
      calls === 2 &&
        ledger.list()[0]?.receipt?.invoice &&
        ledger.list()[0]?.state === "confirmed",
    );
    return {
      stage,
      bytes: size,
      calls,
      verifiedSale: ledger.list()[0]?.receipt?.saleId,
      restoreMs: performance.now() - start,
    };
  } finally {
    restored.closeSync();
  }
}
let attempt: ReturnType<typeof run> | undefined;
function App() {
  const [message, setMessage] = useState("Checking test journal");
  useEffect(() => {
    attempt ??= run();
    void attempt
      .catch((error) => ({ failure: String(error) }))
      .then(async (result) => {
        const body = JSON.stringify(result);
        setMessage(body);
        await fetch(url + "/result", { method: "POST", body });
      });
  }, []);
  return <Text style={{ margin: 40 }}>{message}</Text>;
}
registerRootComponent(App);
