import reference from "../../../public/storefront.openapi.json";

type Operation = {
  summary: string;
  description: string;
  "x-scope": string;
  parameters: { name: string; in: string }[];
  requestBody?: { content: { "application/json": { schema: { example?: unknown } } } };
  responses: Record<string, unknown>;
};
export const endpoints = Object.entries(reference.paths)
  .map(([path, methods]) => {
    const [verb, raw] = Object.entries(methods)[0];
    const api = raw as Operation;
    return {
      path,
      method: verb.toUpperCase(),
      scope: api["x-scope"],
      title: api.summary,
      description: api.description,
      query: api.parameters.filter((p) => p.in === "query").map((p) => p.name),
      idempotent: api.parameters.some((p) => p.name === "Idempotency-Key"),
      body: api.requestBody?.content["application/json"].schema.example,
      staging: path.includes("/split/") || path.includes("{orderId}/"),
      statuses: Object.keys(api.responses),
    };
  })
  .sort((a, b) => Number(b.path.startsWith("/api/v2")) - Number(a.path.startsWith("/api/v2")));

export const languages = ["Node.js", "Next.js", "PHP", "Laravel"] as const;
export function snippet(
  api: (typeof endpoints)[number],
  language: (typeof languages)[number],
  id: number,
) {
  const path =
    api.path.replace(/\{\w+\}/g, String(id)) +
    (api.path.endsWith("/inventory") ? "?variantIds=" + id : "");
  const post = api.method === "POST",
    body = JSON.stringify(api.body ?? {}, null, 2);
  const env = api.staging ? "REPLACE_ON_ISOLATED_STAGING" : "sandbox";
  // Keep separate example purchases distinct when testing both API versions.
  const reference = api.path.startsWith("/api/v1/") ? "demo-order-v1-01" : "demo-order-01";
  const ref = api.idempotent ? ', "Idempotency-Key": "' + reference + '"' : "";
  const options = `{
  method: "${api.method}", redirect: "error", cache: "no-store",
  signal: AbortSignal.timeout(15000),
  headers: { Authorization: "Bearer " + process.env.EZPOS_SECRET_KEY,
    "Content-Type": "application/json", "X-Ezpos-Environment": "${env}"${ref} }${post ? ",\n  body: JSON.stringify(" + body + ")" : ""}
}`;
  if (language === "Node.js" || language === "Next.js") {
    const call = `const response = await fetch(process.env.EZPOS_API_URL + "${path}", ${options});
if (!response.ok) throw new Error("Storefront HTTP " + response.status);
const result = await response.json();`;
    return language === "Node.js"
      ? call + "\nconsole.log(result);"
      : 'import "server-only";\n\nexport async function requestStorefront() {\n  ' +
          call.replaceAll("\n", "\n  ") +
          "\n  return result;\n}";
  }
  const php = body.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  if (language === "Laravel")
    return `// Configure services.ezpos.url and services.ezpos.secret from server environment.
return \\Illuminate\\Support\\Facades\\Http::withToken(config('services.ezpos.secret'))
    ->withHeaders(['X-Ezpos-Environment' => '${env}'${api.idempotent ? ", 'Idempotency-Key' => '" + reference + "'" : ""}])
    ->withoutRedirecting()->timeout(15)
    ->${api.method.toLowerCase()}(config('services.ezpos.url') . '${path}'${post ? ", json_decode('" + php + "', true, 512, JSON_THROW_ON_ERROR)" : ""})
    ->throw()->json();`;
  return `<?php
$ch = curl_init(getenv('EZPOS_API_URL') . '${path}');
curl_setopt_array($ch, [
  CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 15,
  CURLOPT_HTTPHEADER => [
    'Authorization: Bearer ' . getenv('EZPOS_SECRET_KEY'),
    'Content-Type: application/json', 'X-Ezpos-Environment: ${env}',${api.idempotent ? "\n    'Idempotency-Key: " + reference + "'," : ""}
  ],${post ? "\n  CURLOPT_POST => true, CURLOPT_POSTFIELDS => '" + php + "'," : ""}
]);
$body = curl_exec($ch);
$status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
if ($body === false || $status < 200 || $status >= 300) throw new RuntimeException("HTTP $status");
$data = json_decode($body, true, 512, JSON_THROW_ON_ERROR);`;
}
