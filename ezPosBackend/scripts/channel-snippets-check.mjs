// Run the exact code emitted by the explorer in separate processes. Only use
// the synthetic, sandbox-only identity issued by channel-starters-check.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { endpoints, snippet } from "../../ezPosWebsite/src/app/developers/examples.ts";

const laravel = String.raw`<?php
require 'vendor/autoload.php';
$app = new Illuminate\Container\Container();
$app->singleton(Illuminate\Http\Client\Factory::class);
Illuminate\Support\Facades\Facade::setFacadeApplication($app);
function config($name) { return getenv($name==='services.ezpos.url'?'EZPOS_API_URL':'EZPOS_SECRET_KEY'); }
$result = (function(){
`;
async function run(language, source, cwd, env) {
  const php = ["Laravel", "PHP"].includes(language);
  if (language === "Laravel") source = laravel + source + "\n})(); echo json_encode($result);";
  if (language === "PHP") source += "\necho json_encode($data);";
  if (language === "Next.js") source += "\nconsole.log(JSON.stringify(await requestStorefront()));";
  if (language === "Node.js")
    source = source.replace("console.log(result);", "console.log(JSON.stringify(result));");
  const child = spawn(
    php ? "php" : process.execPath,
    php ? [] : ["--conditions=react-server", "--input-type=module"],
    {
      cwd: cwd(php ? "php-storefront" : "nextjs-storefront"),
      env,
      windowsHide: true,
      timeout: 22000,
    },
  );
  let text = "";
  child.stdout.on("data", (chunk) => (text += chunk));
  child.stderr.resume();
  child.stdin.end(source);
  const [code] = await once(child, "close");
  assert.equal(code, 0, language + " snippet failed");
  const result = JSON.parse(text);
  assert.ok(result.success && result.sandbox);
  return result.data ?? result;
}
export async function checkSnippets(env, folder, reset) {
  assert.match(env.EZPOS_API_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  const languages = ["Node.js", "Next.js"];
  if (process.argv.includes("--php")) languages.push("PHP");
  if (process.argv.includes("--laravel")) languages.push("Laravel");
  for (const language of languages) {
    await reset();
    const operations = endpoints.filter((op) => !op.staging);
    const last = (op) => (op.path.endsWith("/orders") ? 1 : op.path.endsWith("{orderId}") ? 2 : 0);
    let proof;
    const ids = {};
    for (const op of operations.sort((a, b) => last(a) - last(b))) {
      const version = op.path.split("/")[2];
      const source = snippet(
        op,
        language,
        ids[version] && last(op) === 2 ? ids[version] : 1,
      ).replaceAll("REPLACE_WITH_QUOTE_TOKEN", proof ?? "");
      const result = await run(language, source, folder, env);
      if (op.path.endsWith("/quote")) proof = result.quoteToken;
      if (last(op) === 1) {
        assert.equal(result.total, 500);
        ids[version] = result.orderId;
      }
      if (last(op) === 2) assert.equal(result.id, ids[version]);
    }
    assert.equal(operations.length, 16);
    console.log(language, operations.length, "sandbox explorer examples passed");
  }
}
