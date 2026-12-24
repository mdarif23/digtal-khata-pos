// Config-only. Optionally pass the pre-move Git revision for a full comparison.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const contexts = {
  backend: "", pos: "", website: "apps/website", storefront: "apps/storefront",
  caddy: "infrastructure/caddy", minio: "infrastructure/minio", "minio-init": "infrastructure/minio",
};
const mounts = {
  backend: ["product-media:/home/node/.ezpos/media"], caddy: ["caddy-config:/config", "caddy-data:/data"],
  minio: ["minio-data:/data"], postgres: ["pgdata:/var/lib/postgresql/data"],
};
const required = [
  "POSTGRES_PASSWORD=lab-password", "AUTH_JWT_SECRET=lab-secret",
  "STOREFRONT_RENDERER_TOKEN=lab-renderer", "MINIO_ROOT_PASSWORD=lab-objects",
  "ACME_EMAIL=qa@example.invalid", "DNS_PROVIDER_API_TOKEN=lab-dns",
];
const overrides = [
  "S3_BUCKET=lab-media", "S3_BACKUP_BUCKET=lab-backup", "API_ORIGIN=https://api.example.invalid",
  "STAGING_API_PORT=4311", "STAGING_WEBSITE_PORT=4312", "STAGING_POS_PORT=4313",
];

function render(sandbox, project, staging, reference) {
  const standalone = process.env.EZPOS_COMPOSE_EXE;
  const args = standalone ? [] : ["compose"];
  const files = ["docker-compose.yml"];
  if (staging) files.push("docker-compose.staging.yml");
  for (const file of files) {
    const copy = join(project, file);
    writeFileSync(copy, reference ? git("show", reference + ":" + file) : readFileSync(join(root, file)));
    args.push("-f", copy);
  }
  return JSON.parse(execFileSync(standalone ? resolve(standalone) : "docker", [...args, "config", "--format", "json"], {
    cwd: sandbox, encoding: "utf8", timeout: 15000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: sandbox, USERPROFILE: sandbox, DOCKER_CONFIG: join(sandbox, ".docker"),
    },
  }));
}

function verify({ name, services, volumes }, project, staging, custom) {
  assert.equal(name, "rc-layout-lab");
  assert.deepEqual(Object.keys(services).sort(), [...Object.keys(contexts), "postgres"].sort());
  const ports = custom ? [4311, 4312, 4313] : [3000, 3001, 5173];
  const bindings = { caddy: ["*:443:443/tcp", "*:443:443/udp", "*:80:80/tcp"] };
  if (staging) {
    bindings.backend = ["127.0.0.1:" + ports[0] + ":3000/tcp"];
    bindings.website = ["127.0.0.1:" + ports[1] + ":3001/tcp"];
    bindings.pos = ["127.0.0.1:" + ports[2] + ":80/tcp"];
  }
  for (const [service, item] of Object.entries(services)) {
    assert.deepEqual((item.ports ?? []).map(p =>
      [p.host_ip || "*", p.published, p.target].join(":") + "/" + p.protocol).sort(), bindings[service] ?? []);
    const attached = (item.volumes ?? []).map(v => {
      assert.equal(v.type, "volume");
      assert.equal(volumes[v.source].name, name + "_" + v.source);
      return v.source + ":" + v.target;
    });
    assert.deepEqual(attached.sort(), mounts[service] ?? []);
  }
  for (const [service, folder] of Object.entries(contexts)) {
    const { build } = services[service];
    assert.equal(build.context, join(project, folder));
    const file = join(root, folder, build.dockerfile ?? "Dockerfile");
    assert(lstatSync(file).isFile(), file);
  }
  const init = services["minio-init"];
  assert.equal(services.minio.build.target, "server");
  assert.equal(init.build.target, "client");
  const policy = init.entrypoint.join(" ").replaceAll("$$", "$");
  assert(policy.includes('test "$S3_BUCKET" != "$S3_BACKUP_BUCKET"'));
  assert(policy.includes('mc anonymous set download local/${S3_BUCKET:-ezpos-media}'));
  assert(policy.includes('mc anonymous set none local/${S3_BACKUP_BUCKET:-ezpos-backups}'));
  for (const { environment } of [services.backend, init]) {
    assert.equal(environment.S3_BUCKET, custom ? "lab-media" : "ezpos-media");
    assert.equal(environment.S3_BACKUP_BUCKET, custom ? "lab-backup" : "ezpos-backups");
  }
  assert.equal(services.caddy.environment.TLS_ASK_TOKEN, services.backend.environment.STOREFRONT_RENDERER_TOKEN);
  assert.equal(services.pos.build.args.VITE_API_URL, custom ? "https://api.example.invalid/api" : "https://api.ezpos.com/api");
}

// Exercise automatic .env lookup from outside the project without reading
// developer settings. The storage probe uses the verified custom base model.
export function checkComposeLayout(revision) {
  const reference = revision && git("rev-parse", "--verify", "--end-of-options", revision + "^{commit}").trim();
  for (const file of ["infrastructure/caddy/Caddyfile", "infrastructure/nginx/ezpos.conf", "apps/web-pos/nginx-spa.conf"]) {
    assert(lstatSync(join(root, file)).isFile(), file);
  }
  const sandbox = mkdtempSync(join(tmpdir(), "ezpos-compose-"));
  const project = join(sandbox, "rc-layout-lab");
  let storage;
  try {
    mkdirSync(project);
    for (const staging of [false, true]) for (const custom of [false, true]) {
      writeFileSync(join(project, ".env"), [...required, ...(custom ? overrides : [])].join("\n") + "\n");
      const model = render(sandbox, project, staging);
      verify(model, project, staging, custom);
      if (custom && !staging) storage = { server: model.services.minio, client: model.services["minio-init"] };
      if (reference) {
        const expected = render(sandbox, project, staging, reference);
        const previous = {
          caddy: "caddy", minio: "minio", "minio-init": "minio", storefront: "ezPosStorefront",
          website: "ezPosWebsite",
        };
        for (const [service, folder] of Object.entries(previous)) {
          const { build } = expected.services[service];
          if (build.context === join(project, folder)) build.context = join(project, contexts[service]);
        }
        if (expected.services.backend.build.dockerfile === "ezPosBackend/Dockerfile")
          expected.services.backend.build.dockerfile = "apps/api/Dockerfile";
        if (expected.services.pos.build.dockerfile === "pos/Dockerfile")
          expected.services.pos.build.dockerfile = "apps/web-pos/Dockerfile";
        assert.deepEqual(model, expected);
      }
    }
    console.log("Compose base and staging passed with defaults and overrides" + (reference ? " against " + reference : ""));
    return storage;
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  assert(process.argv.length <= 3, "Usage: node scripts/check-compose-layout.mjs [pre-move-revision]");
  checkComposeLayout(process.argv[2]);
}
