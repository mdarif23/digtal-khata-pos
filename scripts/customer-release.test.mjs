import { test } from "node:test";
import assert from "node:assert/strict";
import { checkUpgrade, releaseOrigins } from "./customer-release.mjs";

const env = {
  SITE_ORIGIN:"https://store.retail.invalidated",APP_URL:"https://store.retail.invalidated",
  API_ORIGIN:"https://api.retail.invalidated",BACKEND_URL:"https://api.retail.invalidated",
  POS_ORIGIN:"https://pos.retail.invalidated",
  EZPOS_WINDOWS_CERT_SHA1:"0".repeat(40),EZPOS_WINDOWS_PUBLISHER:"Fixture",
};
const pair = {schema:1,...releaseOrigins(env),
  windows:{version:"1.9.0",bytes:55,sha256:"cc".repeat(32)},
  android:{version:"2.0.0",bytes:44,sha256:"ab".repeat(32)}};

test("server and installed releases share one service identity",()=>{
  assert.equal(pair.apiOrigin,env.BACKEND_URL);
  for (const patch of [{API_ORIGIN:"https://api.ezpos.invalid"},{POS_ORIGIN:env.APP_URL},
    {SITE_ORIGIN:"https://other.invalidated"},{APP_URL:"http://localhost:3001"},
    {BACKEND_URL:"https://another.invalidated"},{VITE_API_URL:env.API_ORIGIN+"/other"}])
    assert.throws(()=>releaseOrigins({...env,...patch}));
});

test("upgrade allows one platform at a time but rejects rollback and version replacement",()=>{
  assert.equal(checkUpgrade(pair,null),pair);
  const update={...pair,windows:{...pair.windows,version:"1.10.0",sha256:"bc".repeat(32)}};
  assert.equal(checkUpgrade(update,pair),update);
  assert.throws(()=>checkUpgrade(pair,update));
  assert.throws(()=>checkUpgrade({...pair,siteOrigin:"https://other.invalidated"},pair));
  for (const patch of [{bytes:101},{sha256:"00".repeat(32)},{version:"1.9.0-preview"},{version:"1.10.0",bytes:0}])
    assert.throws(()=>checkUpgrade({...pair,windows:{...pair.windows,...patch}},pair));
});
