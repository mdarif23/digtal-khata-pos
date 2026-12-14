// Run from ezPosLocalServer with the backend's tsx loader and a local OpenSSL executable.
// The certificate lives only in a temporary directory and is trusted by this test alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { get } from "node:https";
import { once } from "node:events";

test("store HTTPS serves local POS and API on one restricted origin", async t => {
  const backend = createRequire(new URL("../ezPosBackend/package.json", import.meta.url));
  const { tsImport } = backend("tsx/esm/api");
  const { storeEndpoint } = await tsImport("../ezPosBackend/src/store/endpoint.ts", import.meta.url);
  const root = mkdtempSync(join(tmpdir(), "ezpos-tls-"));
  t.after(() => rmSync(root, {force:true,recursive:true}));
  const key = join(root,"key.pem"), cert = join(root,"cert.pem"), dist = join(root,"web");
  mkdirSync(dist);
  writeFileSync(join(dist,"index.html"), "store-login");
  execFileSync(process.env.EZPOS_TEST_OPENSSL || "openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"
  ], {stdio:"ignore",windowsHide:true});
  Object.assign(process.env, {EZPOS_POS_DIST:dist,EZPOS_TLS_CHAIN:cert,EZPOS_TLS_KEY:key,EZPOS_STORE_NETWORKS:""});
  const api = backend("express")();
  api.get("/api/check", (_req,res) => res.send("ok"));
  assert.throws(() => storeEndpoint(api,"http://127.0.0.1"), /HTTPS/);
  assert.throws(() => storeEndpoint(api,"https://wrong.example"), /certificate/);
  const server = storeEndpoint(api,"https://127.0.0.1");
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const request = (path, headers={}) => new Promise((resolve,reject) => {
    get({servername:"localhost", hostname:"127.0.0.1", port:server.address().port, ca:readFileSync(cert), path,
      headers:{host:"127.0.0.1",...headers}}, res => {
      let body="";
      res.on("data",d => body+=d).on("end",() => resolve([res.statusCode,body]));
    }).on("error",reject);
  });
  assert.deepEqual(await request("/?store-login"),[200,"store-login"]);
  assert.deepEqual(await request("/api/check"),[200,"ok"]);
  assert.match((await request("/config.js"))[1],/apiUrl:"\/api",storeMode:true/);
  assert.equal((await request("/api/check",{origin:"https://other.example"}))[0],403);
  assert.equal((await request("/",{host:"other.example"}))[0],403);
  assert.equal((await request("/key.pem"))[0],404);
});
