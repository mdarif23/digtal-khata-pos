import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runE2ESql } from "./global-setup";
import { interruptRegister } from "./windows-interruption";
import { authHeaders, BACKEND, seedBusiness, seedProduct } from "./helpers";

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function packagedBuild(executable: string) {
  expect(isAbsolute(executable)).toBe(true);
  const archive = join(dirname(executable), "resources", "app.asar");
  return { executable, hash: digest(readFileSync(archive)) };
}

// Read the real journal only while Electron is stopped. Opening it through the
// application's Journal constructor here would itself run schema setup.
function inspectQueue(profile: string, applied: number, pending: boolean) {
  const db = new DatabaseSync(join(profile, "register.sqlite"), { readOnly: true });
  try {
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(0);
    const rows = db
      .prepare(
        `SELECT o.id, o.record, o.state, o.created, r.sale, r.body
      FROM operations o LEFT JOIN receipts r ON r.scope=o.scope AND r.id=o.id ORDER BY o.rowid`,
      )
      .all();
    expect(rows).toHaveLength(applied + Number(pending));
    return rows.map((row, index) => {
      const record = JSON.parse(String(row.record));
      expect(record.version).toBe(1);
      expect(record.kind).toBe("sale");
      expect(record.payload.idempotencyKey).toBe(row.id);
      expect(row.id).toMatch(/^[a-f0-9-]{36}$/i);
      const confirmed = index < applied;
      expect(row.state).toBe(confirmed ? "applied" : "sent");
      if (confirmed) {
        const receipt = JSON.parse(String(row.body));
        expect(receipt.saleId).toBe(row.sale);
        expect(receipt.finalTotal).toBe(100);
      } else {
        expect(row.body).toBeNull();
      }
      return {
        key: String(row.id),
        created: Number(row.created),
        saleId: row.sale,
        payload: record.payload,
        receipt: row.body ? digest(String(row.body)) : null,
      };
    });
  } finally {
    db.close();
  }
}

// The backend has already committed. Withhold its reply in this disposable
// Electron main process so the SQLite record is still "sent" at termination.
async function interruptReply(app: ElectronApplication) {
  await app.evaluate(() => {
    const send = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const response = await send(...args);
      if (response.url.endsWith("/api/sales") && response.status === 201) {
        const { id, invoiceNumber } = (await response.json()).data.sale;
        Reflect.set(globalThis, "acceptedSale", { id, invoiceNumber });
        return new Promise<Response>(() => {});
      }
      return response;
    };
  });
}

async function stopAfterCommit(app: ElectronApplication) {
  const accepted = () => app.evaluate(() => Reflect.get(globalThis, "acceptedSale"));
  await expect.poll(accepted, { timeout: 12000 }).toBeTruthy();
  const sale = await accepted();
  await interruptRegister(app);
  return sale as { id: number; invoiceNumber: string };
}

async function closeShift(page: Page) {
  const result = await page.evaluate(async () => {
    const shift = (await (await fetch("/api/sessions/current")).json()).data;
    const res = await fetch("/api/sessions/" + shift.id + "/close", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ countedCash: 100 }),
    });
    return res.status;
  });
  expect([200, 201]).toContain(result);
}

test("Windows upgrade and rollback preserve committed cash and the original queued request", async ({
  request,
}) => {
  test.skip(process.env.EZPOS_UPGRADE_DRILL !== "1", "Dedicated isolated Windows upgrade drill");
  test.setTimeout(150000);
  expect(process.env.INTEGRATION_TESTS).toBe("1");
  expect(process.env.EZPOS_WINDOWS_PILOT).toBe("true");
  expect(process.env.EZPOS_NATIVE_ENROLLMENT).toBe("true");
  const local = ["localhost", "127.0.0.1", "[::1]"];
  const db = new URL(process.env.E2E_DATABASE_URL!);
  expect(local).toContain(db.hostname);
  expect(db.pathname).toBe("/ezpos_test");
  expect(local).toContain(new URL(BACKEND).hostname);
  const previous = packagedBuild(process.env.EZPOS_UPGRADE_FROM_EXE!);
  const candidate = packagedBuild(process.env.EZPOS_PILOT_EXE!);
  const fresh = process.env.EZPOS_FIRST_LAUNCH_DRILL === "1";
  expect(previous.hash).not.toBe(candidate.hash);
  const profile = mkdtempSync(join(tmpdir(), "ezpos-upgrade-"));
  const shop = await seedBusiness(request);
  const name = "Upgrade fixture " + Date.now();
  const { variantId } = await seedProduct(request, shop, name, 10);
  const post = async (route: string, data: unknown) => {
    const res = await request.post(BACKEND + "/api/" + route, { headers: authHeaders(shop), data });
    expect(res.ok(), route + " HTTP " + res.status()).toBe(true);
    return (await res.json()).data;
  };
  const terminal = await post("terminals", { name: "Upgrade counter" });
  const drawer = await post("registers", { name: "Upgrade drawer" });
  const claim = await post("devices/issue", { kind: "station", terminalId: terminal.id, confirmed: true });
  const business = shop.businessId;
  for (const id of [business, variantId, terminal.id])
    expect(Number.isSafeInteger(id) && id > 0).toBe(true);
  const versions = new Map<string, string>();
  let paired = false;
  async function run<T>(
    build: typeof previous,
    action: (app: ElectronApplication, page: Page) => Promise<T>,
  ) {
    const app = await _electron.launch({
      executablePath: build.executable,
      args: ["--user-data-dir=" + profile],
      timeout: 20000,
    });
    try {
      const page = await app.firstWindow();
      const identity = await app.evaluate(({ app }) => ({
        profile: app.getPath("userData"),
        version: app.getVersion(),
      }));
      expect(identity.profile).toBe(profile);
      versions.set(build.hash, identity.version);
      if (!paired) {
        if (fresh) {
          await expect(page.getByText(/Local storage ready/)).toBeVisible({ timeout: 25000 });
          const state = JSON.parse(readFileSync(join(profile, "Local State"), "utf8"));
          expect(Boolean(state?.os_crypt?.encrypted_key)).toBe(true);
        }
        for (const [key, value] of Object.entries({
          origin: BACKEND,
          businessId: business,
          locationId: shop.locationId,
          terminalId: terminal.id,
          code: claim.code,
          email: shop.email,
          password: shop.password,
        }))
          await page.locator('input[name="' + key + '"]').fill(String(value));
        await page.locator('input[type="checkbox"]').check();
        await page.locator('button[type="submit"]').click();
        paired = true;
      } else {
        await page.getByText("Resume protected session").click();
      }
      return await action(app, page);
    } finally {
      await app.close().catch(() => {});
    }
  }

  // Legacy builds must establish a durable profile before their first shift.
  // In the fresh scenario the new build has to protect the first launch itself.
  if (!fresh) {
    await run(previous, async (_app, page) => {
      await expect(page.getByText(name, { exact: true }).first()).toBeVisible({ timeout: 15000 });
    });
    inspectQueue(profile, 0, false);
  }
  let history: ReturnType<typeof inspectQueue> = [];
  const upgrade = ["upgrade", previous, candidate] as const;
  const rollback = ["rollback", candidate, previous] as const;
  const sequence = fresh ? [rollback, upgrade] : [upgrade, rollback];
  for (const [step, writer, reader] of [
    ...sequence,
    ["restored", fresh ? candidate : previous, null] as const,
  ]) {
    const original = await run(writer, async (app, page) => {
      const product = page.getByText(name, { exact: true }).first();
      await expect(product).toBeVisible({ timeout: 15000 });
      const opened = await page.evaluate(
        async (id) =>
          (
            await fetch("/api/registers/" + id + "/open", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ openingCash: 0 }),
            })
          ).status,
        drawer.id,
      );
      expect(opened).toBe(201);
      await product.click();
      await page.getByRole("button", { name: /charge customer/i }).click();
      await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("120");
      if (reader) await interruptReply(app);
      const reply = reader ? null : page.waitForResponse((r) => r.url().endsWith("/api/sales"));
      await page.getByRole("button", { name: "Confirm Payment" }).click();
      if (reader) return stopAfterCommit(app);
      const response = await reply!;
      expect(response.status()).toBe(201);
      await closeShift(page);
      return (await response.json()).data.sale;
    });
    expect(Number.isSafeInteger(original.id) && original.id > 0).toBe(true);
    let recoveryMs: number | null = null;
    if (reader) {
      const journal = inspectQueue(profile, history.length, true);
      expect(journal.slice(0, -1)).toEqual(history);
      const saved = journal.at(-1)!;
      await run(reader, async (_app, page) => {
        const retry = page.getByRole("button", { name: "Retry checkout" });
        await expect(retry).toBeVisible({ timeout: 15000 });
        const reply = page.waitForResponse((r) => r.url().endsWith("/api/sales"), { timeout: 12000 });
        await retry.click();
        const replay = await reply;
        expect(replay.status()).toBe(201);
        expect(replay.request().postDataJSON()).toEqual(saved.payload);
        expect((await replay.json()).data.sale).toMatchObject(original);
        recoveryMs = Date.now() - saved.created;
        expect(recoveryMs).toBeGreaterThanOrEqual(0);
        await closeShift(page);
      });
    }
    const n = history.length + 1;
    const ledger = inspectQueue(profile, n, false);
    expect(ledger.slice(0, -1)).toEqual(history);
    expect(ledger.at(-1)!.saleId).toBe(original.id);
    const key = ledger.at(-1)!.key;
    runE2ESql(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM sales WHERE business_id=${business} AND id=${original.id} AND idempotency_key='${key}')
        OR (SELECT count(*) FROM sales WHERE business_id=${business}) <> ${n}
        OR (SELECT count(*) FROM sale_payments WHERE business_id=${business}) <> ${n}
        OR (SELECT count(*) FROM inventory_movements WHERE business_id=${business} AND movement_type='sale') <> ${n}
        OR EXISTS (SELECT FROM inventory_movements WHERE business_id=${business} AND movement_type='return')
        OR (SELECT count(*) FROM register_sessions WHERE business_id=${business}) <> ${n}
        OR (SELECT count(*) FROM register_transactions WHERE business_id=${business} AND type='sale') <> ${n}
        OR (SELECT count(DISTINCT session_id) FROM register_transactions WHERE business_id=${business} AND type='sale') <> ${n}
        OR (SELECT count(DISTINCT invoice_number) FROM sales WHERE business_id=${business}) <> ${n}
        OR (SELECT count(DISTINCT s.id) FROM sales s JOIN sale_payments p ON p.sale_id=s.id AND p.business_id=s.business_id
          JOIN inventory_movements m ON m.business_id=s.business_id AND m.reference_id=s.id AND m.reference_type='sale'
          JOIN register_transactions t ON t.business_id=s.business_id AND t.reference_id=s.id AND t.type='sale'
          JOIN register_sessions r ON r.id=t.session_id AND r.business_id=s.business_id
          WHERE s.business_id=${business} AND s.terminal_id=${terminal.id} AND s.final_total=100 AND s.due_amount=0
          AND p.payment_method='cash' AND p.amount=100 AND p.tendered=120 AND m.variant_id=${variantId} AND m.quantity=1
          AND t.amount=100 AND r.terminal_id=${terminal.id} AND r.status='closed'
          AND r.difference=0 AND r.expected_cash=100 AND r.counted_cash=100) <> ${n}
        OR (SELECT sum(quantity) FROM inventory_stock WHERE business_id=${business} AND variant_id=${variantId}) IS DISTINCT FROM ${10 - n}
        OR EXISTS (SELECT FROM inventory_stock WHERE business_id=${business} AND reserved_quantity<>0)
        OR EXISTS (SELECT FROM register_sessions WHERE business_id=${business} AND opening_cash<>0)
        OR EXISTS (SELECT FROM sales WHERE business_id=${business} AND status<>'completed')
        OR EXISTS (SELECT FROM inventory_reservations WHERE business_id=${business})
        OR EXISTS (SELECT FROM sale_refunds WHERE business_id=${business})
        OR EXISTS (SELECT FROM sync_outbox WHERE business_id=${business} AND state<>'acknowledged')
        OR EXISTS (SELECT FROM hardware_commands WHERE business_id=${business})
      THEN RAISE EXCEPTION 'Unreconciled Windows pilot close'; END IF;
    END $$;`);
    history = ledger;
    if (process.env.EZPOS_RECONCILIATION_RUN) {
      console.log(
        "RECONCILED_CLOSE",
        JSON.stringify({
          run: process.env.EZPOS_RECONCILIATION_RUN,
          group: "windows",
          close: n,
          drawers: n,
          sales: n,
          gross: 100 * n,
          paid: 100 * n,
          refunds: 0,
          cash: 100 * n,
          due: 0,
          confirmed: 0,
          released: 0,
          reserved: 0,
          sold: n,
          returned: 0,
          stock: 10 - n,
          pending: 0,
          oldestMs: null,
          recoveryMs,
        }),
      );
    }
    console.log(
      "PILOT_CLOSE",
      JSON.stringify({ step, closes: n, cash: 100 * n, remaining: 10 - n, pending: 0 }),
    );
  }
  console.log(
    "WINDOWS_UPGRADE",
    JSON.stringify({
      previous: previous.hash,
      candidate: candidate.hash,
      fresh,
      versions: [versions.get(previous.hash), versions.get(candidate.hash)],
      journal: 1,
      closes: history.length,
    }),
  );
});
