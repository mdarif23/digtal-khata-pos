import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";

// Terminate a real process without unwinding. Each successor starts with an
// empty memory cache and only the previous worker's durable dispatch record.
test("restart after dispatch, lost acknowledgement and cleanup never reissues a command",()=>{
  const profile=mkdtempSync(join(tmpdir(),"bridge-restart-"));
  function worker(body:string,expected=0) {
    const result=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",`
      import assert from "node:assert/strict";
      import {executionLog} from "./src/services/execution.ts";
      const log=executionLog({backendUrl:"http://127.0.0.1:1"},{terminalId:4,pairedAt:"2026-12-01T00:00:00Z"});
      ${body}
    `],{env:{...process.env,EZPOS_BRIDGE_DATA_DIR:profile},windowsHide:true,encoding:"utf8",timeout:30000});
    assert.equal(result.status,expected,result.stderr);
  }
  worker("assert.equal(log.begin(101),true);process.exit(71);",71);
  worker("assert.equal(log.begin(101),false);assert.deepEqual(log.pending(),[]);assert.ok(log.begin(102));log.record(102,'completed');process.exit(72);",72);
  worker("assert.equal(log.begin(102),false);assert.deepEqual(log.pending(),[{id:102,status:'completed'}]);log.confirmed(102);");
  worker("assert.deepEqual(log.pending(),[]);assert.equal(log.begin(101),false);assert.equal(log.begin(102),false);");
});
