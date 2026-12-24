import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";

test("Windows administration previews all 15 service plans without changing any service",{skip:process.platform!=="win32"},()=>{
  const script=fileURLToPath(new URL("./windows/services.ps1",import.meta.url));
  const plans=JSON.parse(execFileSync("pwsh.exe",["-NoProfile","-NonInteractive","-Command",`
    $ErrorActionPreference='Stop'
    $rows=foreach($role in 'counter','server','combined'){
      foreach($action in 'install','update','repair','rollback','uninstall'){
        $plan=@(& $env:EZPOS_PREVIEW_SCRIPT -Role $role -Action $action -Version 42)
        [pscustomobject]@{role=$role;action=$action;services=$plan}
      }
    }
    $rows|ConvertTo-Json -Depth 4 -Compress
  `],{windowsHide:true,encoding:"utf8",env:{...process.env,EZPOS_PREVIEW_SCRIPT:script}}));
  assert.equal(plans.length,15);
  for(const {role,action,services} of plans){
    const expected=role==="server"?["ezPosStore"]:role==="counter"?["ezPosBridge"]:["ezPosStore","ezPosBridge"];
    assert.deepEqual(services.map(item=>item.Name),action==="uninstall"?expected.reverse():expected);
    for(const item of services){
      assert.equal(item.Start,"Automatic");
      assert.equal(item.Action,action);
      assert.ok(item.Root.endsWith("42-"+role));
      assert.equal(item.Dependency,item.Name==="ezPosStore"?"postgresql-x64-18":role==="combined"?"ezPosStore":null);
    }
  }
});
