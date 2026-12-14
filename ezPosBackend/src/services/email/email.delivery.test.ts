import { it } from "node:test";
import assert from "node:assert/strict";
import { env } from "../../config/env.js";
import { sendEmail, verificationDelivery } from "./email.service.js";
import { renderVerifyEmail } from "./email.templates.js";

it("requires a provider acknowledgement and handles rejected or unavailable delivery", async (t) => {
  const original = {emailProvider:env.emailProvider,emailFrom:env.emailFrom,resendApiKey:env.resendApiKey};
  t.after(() => { Object.assign(env,original); });
  const email = {to:"shop@example.invalid",...renderVerifyEmail("https://example.invalid/verify?token=fixture")};
  let response: Response | undefined;
  const calls: string[]=[];
  t.mock.method(globalThis, "fetch", async (url:string, options:RequestInit) => {
    calls.push(url);
    assert.equal(options.method,"POST");
    assert.deepEqual(JSON.parse(String(options.body)).to,[email.to]);
    if(!response) throw new Error("offline");
    return response;
  });
  Object.assign(env,{emailProvider:"resend",emailFrom:"sender@example.invalid",resendApiKey:"offline-fixture"});
  for(const body of [{id:"sample"},{data:{id:"sample"}}]) {
    response=Response.json(body);
    assert.deepEqual(await sendEmail(email), {ok:true,provider:"resend",messageId:"sample"});
  }
  for(const failed of [Response.json({}),new Response("rejected",{status:429}),new Response("invalid"),undefined]) {
    response=failed;
    assert.equal((await sendEmail(email)).ok,false);
  }
  assert.equal(calls.length,6);
  assert.ok(calls.every(url=>url==="https://api.resend.com/emails"));
});
it("only acknowledges verification messages accepted for delivery", () => {
  for (const provider of ["console", "none", "resend"])
    assert.equal(verificationDelivery({provider, ok:true}),"unavailable");
  assert.equal(verificationDelivery({provider:"resend",ok:false}),"failed");
  assert.equal(verificationDelivery({provider:"resend",ok:true,messageId:"fixture"}),"accepted");
});
