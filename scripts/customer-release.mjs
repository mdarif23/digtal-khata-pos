// Offline manifest preparation only. No signing, publication, key or credential access.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { customerConfig } from "../apps/desktop/scripts/customer-config.cjs";
import desktop from "../apps/desktop/package.json" with {type:"json"};
import mobile from "../apps/mobile/app.json" with {type:"json"};

const jszip = createRequire(new URL("../apps/api/package.json",import.meta.url))("jszip");
const read = path => JSON.parse(readFileSync(path,"utf8"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const version = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const pin = /^[a-f0-9]{64}$/;
const windows = desktop.version;
const android = mobile.expo.version;

export function releaseOrigins(env) {
  const config = customerConfig(env);
  const apiOrigin = config.extraMetadata.ezposApiOrigin;
  const siteOrigin = config.extraMetadata.ezposSiteOrigin;
  const posOrigin = env.POS_ORIGIN;
  assert.equal(env.SITE_ORIGIN,siteOrigin,"SITE_ORIGIN must match APP_URL");
  assert.equal(env.BACKEND_URL,apiOrigin,"BACKEND_URL must match API_ORIGIN");
  assert.ok(posOrigin, "POS_ORIGIN is required");
  customerConfig({...env, APP_URL:posOrigin, SITE_ORIGIN:posOrigin});
  assert.equal(new Set([apiOrigin,siteOrigin,posOrigin]).size,3,"Use separate API, site and web POS hosts");
  return {siteOrigin,apiOrigin,posOrigin};
}

export function checkUpgrade(current,previous) {
  assert.equal(current.schema,1);
  if(previous) {
    assert.equal(previous.schema,1);
    for(const host of ["siteOrigin","apiOrigin","posOrigin"])
      assert.equal(current[host],previous[host],"Server change requires separate migration review");
  }
  for(const platform of ["windows","android"]) {
    const now=current[platform];
    assert.match(now.version,version);
    assert.match(now.sha256,pin);
    assert.ok(Number.isSafeInteger(now.bytes) && now.bytes>0);
    if(!previous) continue;
    const old=previous[platform];
    assert.match(old.version,version);
    const before=old.version.split(".").map(Number);
    const diff=now.version.split(".").map((n,i)=>Number(n)-before[i]).find(n=>n!==0);
    if (!diff) assert.deepEqual(now,old,"An existing version cannot change");
    else assert.ok(diff>0,"Downgrade refused");
  }
  return current;
}

export async function verifyFiles(dir,env,previous) {
  const hosts = releaseOrigins(env);
  const win = join(dir,"ezPos-"+windows+"-x64.exe");
  const apk = join(dir,"ezPos-"+android+"-arm64.apk");
  const digest = file => {
    const bytes=readFileSync(file);
    return {sha256:sha(bytes),bytes:bytes.length};
  };
  const desktopFile=digest(win), androidFile=digest(apk);
  assert.deepEqual(read(win+".release.json"),{apiOrigin:hosts.apiOrigin,siteOrigin:hosts.siteOrigin,
    version:windows,appId:"com.ezpos.desktop",sha256:desktopFile.sha256});
  const cfg=await (await jszip.loadAsync(readFileSync(apk))).file("assets/app.config")?.async("string");
  assert.ok(cfg,"Android build information missing");
  const app=JSON.parse(cfg);
  assert.equal(app.android.package,"com.ezpos.mobile");
  assert.equal(app.version,android);
  assert.equal(app.name,"ezPos");
  assert.deepEqual(app.extra.customer,{api:hosts.apiOrigin,site:hosts.siteOrigin,rehearsal:false});
  const code=app.android.versionCode;
  assert.ok(Number.isSafeInteger(code) && code>0 && code<=2100000000);
  if(previous) {
    const priorCode=Number(env.EZPOS_PREVIOUS_ANDROID_CODE);
    assert.ok(Number.isSafeInteger(priorCode) && priorCode>0,"Provide the previous Android version code");
    assert.ok(android===previous.android.version ? code===priorCode : code>priorCode,"Android downgrade or reused code");
  }
  assert.match(env.EZPOS_ANDROID_CERT_SHA256??"",pin,"Pin the approved Android release signer");
  const buildTools=resolve(env.ANDROID_BUILD_TOOLS);
  const data=execFileSync(join(buildTools,"aapt2.exe"),["dump","badging",apk],{encoding:"utf8",windowsHide:true});
  const pkg=data.split(/\r?\n/)[0];
  assert.ok(pkg.startsWith("package: name='com.ezpos.mobile' versionCode='"+code+"' versionName='"+android+"' "));
  assert.match(data,/^native-code: 'arm64-v8a'\s*$/m);
  assert.doesNotMatch(data,/application-debuggable/);
  const proof=execFileSync(join(env.JAVA_HOME,"bin","java.exe"),["-jar",join(buildTools,"lib","apksigner.jar"),
    "verify","--verbose","--print-certs",apk],{encoding:"utf8",windowsHide:true});
  assert.match(proof,/Verified using v[23] scheme .*: true/);
  assert.deepEqual([...proof.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([\da-f]+)\r?$/gm)].map(m=>m[1]),[env.EZPOS_ANDROID_CERT_SHA256]);
  execFileSync(join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe"),
    ["-NoProfile","-NonInteractive","-Command",`
      $ErrorActionPreference = 'Stop'
      $s = Get-AuthenticodeSignature -LiteralPath $env:EZPOS_VERIFY_FILE
      if ($s.Status -ne 'Valid' -or $null -eq $s.TimeStamperCertificate -or
          $s.SignerCertificate.Thumbprint -ne $env:EZPOS_WINDOWS_CERT_SHA1 -or
          $s.SignerCertificate.GetNameInfo('SimpleName',$false) -cne $env:EZPOS_WINDOWS_PUBLISHER) {
        throw 'Verify the approved Windows publisher, timestamp and signature.'
      }`],{windowsHide:true,env:{...env,EZPOS_VERIFY_FILE:win}});
  assert.deepEqual(digest(win),desktopFile);
  assert.deepEqual(digest(apk),androidFile);
  return checkUpgrade({schema:1,...hosts,windows:{version:windows,...desktopFile},
    android:{version:android,...androidFile}},previous);
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [, , folder, prior] = process.argv;
  assert.ok(folder && prior && process.argv.length===4,"Pass a private release folder and the previous manifest (or --first)");
  const value=await verifyFiles(resolve(folder),process.env,prior==="--first"?null:read(prior));
  console.log(JSON.stringify(value));
}
