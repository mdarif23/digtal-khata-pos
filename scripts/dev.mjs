import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import concurrently, { Logger } from "concurrently";

const action = process.argv[2] ?? "start";
const root = realpathSync(process.cwd());
const id = createHash("sha256").update(homedir() + "\0" + root).digest("hex").slice(0, 24);
// Only the launcher that owns this checkout can stop its own child commands.
// Never kill a PID discovered by probing a port.
const endpoint = process.platform === "win32"
  ? "\\\\.\\pipe\\ezpos-dev-" + id
  : join(homedir(), ".ezpos-dev-" + id + ".sock");

function apiPort() {
  let file = {};
  try {
    file = parseEnv(readFileSync("apps/api/.env", "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const setting = key => process.env[key] ?? file[key];
  const store = (setting("EZPOS_RUNTIME")?.trim() ||
    (setting("EZPOS_SYNC_ENABLED")?.trim() === "true" ? "store" : "cloud")) === "store";
  const origin = store && setting("EZPOS_STORE_ORIGIN");
  return origin ? Number(new URL(origin).port || 443) : Number(setting("PORT")) || 3000;
}

const services = [
  { name: "BACKEND", port: apiPort(), prefixColor: "blue", command: "npm run dev -w apps/api" },
  { name: "FRONTEND", port: 5173, host: "localhost", prefixColor: "green", command: "npm run dev -w apps/web-pos" },
  { name: "WEBSITE", port: 3001, prefixColor: "magenta", command: "npm run dev --prefix apps/website" },
  { name: "STOREFRONT", port: 3002, prefixColor: "yellow", command: "npm run dev --prefix apps/storefront" },
];

class DevLogger extends Logger {
  logCommandEvent(message, command) {
    // Windows taskkill returns exit code 1 even for an intentional stop.
    // Preserve actual failures, including the one that stopped other services.
    if (command.killed && message === command.command + " exited with code 1") {
      return super.logCommandEvent("Stopped", command);
    }
    return super.logCommandEvent(message, command);
  }
}

async function available({ host, port }) {
  const probe = createServer();
  try {
    probe.listen({ host, port, exclusive: true });
    await once(probe, "listening");
    return true;
  } catch (error) {
    if (error.code === "EADDRINUSE") return false;
    throw error;
  } finally {
    if (probe.listening) probe.close();
  }
}

async function session(stop) {
  const socket = connect(endpoint);
  socket.setTimeout(20000, () => socket.destroy(new Error("Dev launcher timed out.")));
  try {
    await once(socket, "connect");
    socket.write(stop ? "X" : "?");
    const [reply] = await once(socket, "data");
    if (reply.toString() !== "OK") throw new Error("Unexpected dev launcher response.");
    return true;
  } catch (error) {
    if (["ENOENT", "ECONNREFUSED"].includes(error.code)) return false;
    throw error;
  } finally {
    socket.destroy();
  }
}

async function main() {
  if (!["start", "status", "stop", "restart"].includes(action)) throw new Error("Unknown dev command.");
  const managed = await session(action === "stop" || action === "restart");
  if (action === "stop") {
    console.log(managed ? "Stopped this checkout's dev session." : "No managed session. Other processes were left alone.");
    return;
  }
  if (managed && action === "start") {
    console.log("This checkout already has a dev session. Use npm run dev:status or npm run dev:restart.");
    return;
  }
  const free = await Promise.all(services.map(available));
  if (action === "status") {
    console.log(managed ? "Managed dev session active." : "No managed dev session.");
    services.forEach(({ name, port }, i) => console.log(name, port, free[i] ? "free" : "in use"));
    return;
  }
  const busy = services.filter((_, i) => !free[i]);
  if (busy.length) {
    throw new Error("Already in use: " + busy.map(s => s.name + " " + s.port).join(", ") +
      ". Stop the existing servers in their terminal first. No new services started.");
  }
  if (new Set(services.map(s => s.port)).size !== services.length) {
    throw new Error("The API port conflicts with a frontend port. Check PORT in apps/api/.env.");
  }

  // Claim the session before launching any watcher, even on simultaneous starts.
  const control = createServer();
  control.listen(endpoint);
  await once(control, "listening");
  const stops = [];
  try {
    const commands = services.map(({ name, command, prefixColor }) => ({ name, command, prefixColor }));
    const { result } = concurrently(commands, {
      logger: new DevLogger({ prefixFormat: "name" }),
      killOthersOn: ["failure"],
      killTimeout: 10000,
    });
    control.on("connection", client => {
      client.on("error", () => client.destroy());
      client.setTimeout(25000, () => client.destroy());
      client.once("data", data => {
        if (data.toString() !== "X") return client.end("OK");
        stops.push(client);
        // Use concurrently's Ctrl+C handler so a requested stop is a clean exit.
        if (stops.length === 1) process.emit("SIGINT", "SIGINT");
      });
    });
    await result;
  } finally {
    control.close();
    for (const client of stops) client.end("OK");
  }
}

main().catch(error => {
  console.error(error.code === "EADDRINUSE" ? "A dev session is already starting." :
    error.message ?? "A dev command failed. See the service logs above.");
  process.exitCode = 1;
});
