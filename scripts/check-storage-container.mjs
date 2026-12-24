// The plan only renders Compose. The hosted run builds the two MinIO targets
// without starting the application stack or mounting any of its volumes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkComposeLayout } from "./check-compose-layout.mjs";

const mode = process.argv[2];
assert(process.argv.length === 3 && ["--plan", "--run"].includes(mode),
  "Usage: node scripts/check-storage-container.mjs --plan|--run");
if (mode === "--run") {
  assert(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" &&
    process.env.EZPOS_CI_RUNNER === "github-hosted", "Only use a GitHub-hosted Linux runner");
}

const { server, client } = checkComposeLayout();
const context = fileURLToPath(new URL("../infrastructure/minio/", import.meta.url));
const dockerfile = readFileSync(new URL("../infrastructure/minio/Dockerfile", import.meta.url), "utf8");
for (const role of [server, client]) {
  assert.equal(role.build.dockerfile ?? "Dockerfile", "Dockerfile");
  assert(new RegExp("^FROM runtime AS " + role.build.target + "\\s*$", "m").test(dockerfile));
}
assert(!/^\s*VOLUME\b/im.test(dockerfile));
assert.deepEqual(server.command, ["server", "/data", "--console-address", ":9001"]);
assert.deepEqual(client.entrypoint.slice(0, 2), ["/bin/sh", "-ec"]);
assert.equal(client.entrypoint.length, 3);

// Compose's config output escapes the dollars for round-trip interpolation.
// Run the actual initialization script before testing both buckets with mc
// (authenticated) and BusyBox wget (anonymous, with no mc credentials).
const bootstrap = client.entrypoint[2].replaceAll("$$", "$");
const probe = `
for bucket in "$S3_BUCKET" "$S3_BACKUP_BUCKET"; do
  printf '%s' "$bucket" | mc pipe "local/$bucket/probe.txt"
  test "$(mc cat "local/$bucket/probe.txt")" = "$bucket"
done
wget -T 10 -q -O /tmp/media "http://minio:9000/$S3_BUCKET/probe.txt"
test "$(cat /tmp/media)" = "$S3_BUCKET"
if wget -T 10 -S -O /tmp/backup "http://minio:9000/$S3_BACKUP_BUCKET/probe.txt" 2>/tmp/status; then
  exit 1
fi
grep -Eq 'HTTP/[0-9.]+ 403|403 Forbidden' /tmp/status
echo POLICY_OK
`;
const id = "ezpos-storage-" + randomBytes(10).toString("hex");
const env = {
  MINIO_ROOT_USER: "lab" + randomBytes(8).toString("hex"),
  MINIO_ROOT_PASSWORD: randomBytes(24).toString("hex"),
  S3_BUCKET: client.environment.S3_BUCKET,
  S3_BACKUP_BUCKET: client.environment.S3_BACKUP_BUCKET,
};
const common = ["--network", id, "--read-only", "--tmpfs", "/root", "--tmpfs", "/tmp",
  "--env", "MINIO_ROOT_USER", "--env", "MINIO_ROOT_PASSWORD"];
const serverArgs = [...common, "--network-alias", "minio", "--tmpfs", "/data:rw,size=2g",
  id + ":server", ...server.command];
const clientArgs = [...common, "--env", "S3_BUCKET", "--env", "S3_BACKUP_BUCKET",
  "--entrypoint", client.entrypoint[0], id + ":client", client.entrypoint[1], bootstrap + "\n" + probe];

function docker(args, seconds = 20) {
  return execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    timeout: seconds * 1000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  }).trim();
}

function run() {
  const cleanup = [];
  try {
    for (const { build } of [server, client]) {
      const tag = id + ":" + build.target;
      console.log("Building isolated storage target", build.target);
      docker(["build", "--quiet", "--target", build.target, "--tag", tag, context],
        build.target === "server" ? 660 : 240);
      cleanup.unshift(["image", "rm", tag]);
    }
    const network = docker(["network", "create", "--internal", id]);
    cleanup.unshift(["network", "rm", network]);
    const store = docker(["create", ...serverArgs]);
    cleanup.unshift(["rm", "--force", store]);
    docker(["start", store]);
    const check = docker(["create", ...clientArgs]);
    cleanup.unshift(["rm", "--force", check]);
    assert(docker(["start", "--attach", check], 90).endsWith("POLICY_OK"));
    assert.equal(docker(["inspect", "--format", "{{.State.ExitCode}}", check]), "0");
    console.log("Both authenticated reads passed. Anonymous media succeeded and backup returned HTTP 403.");
  } finally {
    for (const args of cleanup) {
      try { docker(args); }
      catch { console.error("Storage cleanup failed", args[0], args.at(-1)); process.exitCode = 1; }
    }
  }
}

if (mode === "--run") run();
else console.log("Plan verified. MinIO server and client, isolated network, tmpfs, no port publishing. Containers not run.");
