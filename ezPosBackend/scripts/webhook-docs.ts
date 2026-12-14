// node --import tsx scripts/webhook-docs.ts [--check]
import { catalog, exampleEnvelope } from "../src/modules/webhooks/catalog.js";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve("../ezPosWebsite");
function publish(path: string, data: string) {
  const file = resolve(root, path);
  if (process.argv.includes("--check")) {
    if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== data)
      throw Error("Stale catalog " + path);
  } else writeFileSync(file, data);
}
publish(
  "src/lib/webhook-catalog.ts",
  readFileSync("src/modules/webhooks/catalog.ts", "utf8").replaceAll("\r\n", "\n"),
);
const examples = Object.fromEntries(catalog.map(([event]) => [event, exampleEnvelope(event)]));
const schema = {
  type: "object",
  required: ["id", "version", "event", "data", "test", "timestamp"],
  properties: {
    id: { type: "string" },
    event: { enum: catalog.map((x) => x[0]) },
    test: { type: "boolean" },
    version: { const: 1 },
    timestamp: { type: "string", format: "date-time" },
    data: { type: "object" },
    siteId: { type: ["integer", "null"] },
    source: {
      type: "object",
      properties: {
        system: { const: "ezpos" },
        channel: { type: ["string", "null"] },
        siteId: { type: ["integer", "null"] },
      },
    },
    resourceVersion: { type: ["integer", "null"] },
    environment: { enum: ["test", "live"] },
  },
};
const info = { title: "ezPos outbound webhooks", version: "1.0.0" };
const entries = (fn: (key: string, title: string) => unknown) =>
  Object.fromEntries(catalog.map(([key, en]) => [key, fn(key, en)]));
const openapi = {
  openapi: "3.1.0",
  info,
  webhooks: entries((key, en) => ({
    post: {
      summary: en,
      parameters: ["X-Ezpos-Sent-At", "X-Ezpos-Attempt-Id", "X-Ezpos-Signature-V2"].map((name) => ({
        name,
        in: "header",
        required: true,
        schema: { type: "string" },
      })),
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              allOf: [{ $ref: "#/components/schemas/Event" }, { properties: { event: { const: key } } }],
            },
            example: examples[key],
          },
        },
      },
      responses: {
        "204": {
          description: "Stored or verified test",
          headers: {
            "X-Ezpos-Confirmation": {
              description: "For tests, HMAC-SHA256 of X-Ezpos-Attempt-Id with the signing secret",
              schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
            },
          },
        },
      },
    },
  })),
  components: { schemas: { Event: schema } },
};
const asyncapi = {
  asyncapi: "2.6.0",
  info,
  defaultContentType: "application/json",
  channels: entries((key, en) => ({
    subscribe: {
      message: {
        name: key,
        title: en,
        schemaFormat: "application/schema+json;version=draft-07",
        payload: { ...schema, properties: { ...schema.properties, event: { const: key } } },
      },
    },
  })),
};
for (const [name, data] of Object.entries({ schema, examples, openapi, asyncapi }))
  publish("public/webhooks/" + name + ".json", JSON.stringify(data, null, 2) + "\n");
