// Launch only from e2e-check.mts against its isolated loopback printer.
import assert from "node:assert/strict";
import { loadConfig, loadCredentials } from "../src/config/config.js";
import { createDrawerAdapter } from "../src/adapters/index.js";
import { runOnce } from "../src/services/commandLoop.js";
import { executionLog } from "../src/services/execution.js";

const [origin, port, mode, id] = process.argv.slice(2);
assert.equal(process.env.INTEGRATION_TESTS, "1");
assert.ok(process.env.EZPOS_BRIDGE_DATA_DIR);
assert.match(origin!, /^http:\/\/127\.0\.0\.1:\d+$/);
const config = loadConfig(),
  credentials = loadCredentials();
assert.ok(credentials);
assert.equal(config.backendUrl, origin);
assert.equal(config.printers.length, 1);
const printer = config.printers[0]!;
assert.equal(printer.kind, "rawTcp");
assert.equal(printer.host, "127.0.0.1");
assert.equal(String(printer.port), port);
const journal = executionLog(config, credentials);
const send = globalThis.fetch;
if (mode === "before" || mode === "after") {
  globalThis.fetch = async (input, init) => {
    if (
      String(input) === origin + "/api/bridge/commands/" + id + "/ack" &&
      JSON.parse(String(init?.body)).status === "completed"
    ) {
      // The result is already on disk. Simulate a process dying on either
      // side of the HTTP acknowledgement without running cleanup.
      assert.deepEqual(journal.pending(), [
        { id: Number(id), status: "completed" },
      ]);
      if (mode === "before") process.exit(71);
      const response = await send(input, init);
      assert.ok(response.ok);
      await response.arrayBuffer();
      process.exit(72);
    }
    return send(input, init);
  };
}
if (mode === "recover")
  assert.deepEqual(journal.pending(), [
    { id: Number(id), status: "completed" },
  ]);
if (mode === "interrupted") {
  // The peer can receive the bytes before we persist a final result.
  await runOnce(config, credentials, {}, (target) => {
    const adapter = createDrawerAdapter(target);
    return {
      printer: target,
      dispose: () => adapter.dispose(),
      async kick(deadline) {
        const result = await adapter.kick(deadline);
        if (!result.sent) return result;
        process.exit(73);
      },
    };
  });
  assert.fail("Expected the worker to exit after dispatch");
}
if (mode === "uncertain") {
  assert.deepEqual(journal.pending(), []);
  assert.equal(journal.begin(Number(id)), false, "dispatch marker must survive a crash");
}
const handled = await runOnce(config, credentials);
assert.equal(handled, mode === "refused" || mode === "reconnected" ? 1 : 0);
assert.deepEqual(journal.pending(), []);
