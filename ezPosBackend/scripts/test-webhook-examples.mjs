import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
const dir = mkdtempSync(join(tmpdir(), "ezpos-example-"));
const headerKey = randomUUID();
process.env.EZPOS_SECRET = headerKey;
delete process.env.EZPOS_NEXT;
const mac = (v) => createHmac("sha256", headerKey).update(v).digest("hex");
const sent = new Date().toISOString();
const cases = [true, false, false, false].map((test, index) => {
  const raw = JSON.stringify({ test, event: "order.created", version: 1, id: "event_1" });
  return {
    raw,
    headers: {
      "x-ezpos-sent-at": sent,
      "x-ezpos-attempt-id": "test",
      "x-ezpos-signature-v2": "v2=" + mac(sent + "." + raw) + (index === 3 ? "0" : ""),
    },
  };
});
try {
  for (const name of [
    "receiver.py",
    "receiver.php",
    "laravel.php",
    "node.mjs",
    "express.mjs",
    "next.mjs",
    "worker.mjs",
  ])
    writeFileSync(
      join(dir, name),
      readFileSync("../ezPosWebsite/public/webhooks/" + name + ".txt", "utf8").replace(
        'from "express"',
        'from "' + import.meta.resolve("express") + '"',
      ),
    );
  const run = (cmd, args, input = "") => {
    const r = spawnSync(cmd, args, { cwd: dir, input, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr || r.error?.message);
    return r.stdout;
  };
  run("php", ["-l", "laravel.php"]);
  for (const name of ["php", "python", "node", "express", "next"]) {
    process.env.EZPOS_DB = join(dir, name + ".sqlite");
    let results = [];
    if (name === "php")
      results = JSON.parse(
        run(
          "php",
          [
            "-r",
            `require 'receiver.php';$out=[];foreach(json_decode(stream_get_contents(STDIN),true) as $c){[$s,$h]=receiveEzpos($c['raw'],fn($key)=>$c['headers'][strtolower($key)]??null);$out[]=[$s,$h['X-Ezpos-Confirmation']??null];}echo json_encode($out);`,
          ],
          JSON.stringify(cases),
        ),
      );
    else if (name === "python")
      results = JSON.parse(
        run(
          process.env.PYTHON ?? "python",
          [
            "-c",
            `import json,sys,os
sys.path.insert(0,os.getcwd())
import receiver
out=[]
for c in json.load(sys.stdin):
 s,h=receiver.receive(c["raw"].encode(),lambda k:c["headers"].get(k.lower(),""))
 out.append([s,h.get("X-Ezpos-Confirmation")])
print(json.dumps(out))`,
          ],
          JSON.stringify(cases),
        ),
      );
    else {
      const script = `import * as mod from "./${name}.mjs";
 import {once} from "node:events";
 const server=mod.app?.listen(0,"127.0.0.1")??mod.listen?.(0);
 if(server)await once(server,"listening");
 const out=[];
 for(const c of ${JSON.stringify(cases)}){
 const req=new Request("http://127.0.0.1:"+(server?.address().port??12345)+"/ezpos",{method:"POST",body:c.raw,headers:{...c.headers,"content-type":"application/json"}});
 const r=server?await fetch(req):await mod.POST(req);out.push([r.status,r.headers.get("x-ezpos-confirmation")])
 }
 server?.close();console.log(JSON.stringify(out))`;
      results = JSON.parse(run(process.execPath, ["--input-type=module", "-e", script]));
    }
    assert.deepEqual(results, [
      [204, mac("test")],
      [204, null],
      [204, null],
      [401, null],
    ]);
    run(process.execPath, ["worker.mjs"]);
    run(process.execPath, ["worker.mjs"]);
    const db = new DatabaseSync(process.env.EZPOS_DB);
    for (const table of ["inbox", "processed"])
      assert.equal(db.prepare("select count(*) n from " + table).get().n, 1);
    db.close();
    console.log(name, "passed");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
