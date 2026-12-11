#!/usr/bin/env node
// Builds the API reference's OpenAPI document, api-reference/openapi.json,
// and its navigation in docs.json, from the API's full OpenAPI document.
//
// Usage: node scripts/build-api-spec.mjs <full-openapi.json>
//
// The full document is what the BananaSplit server serves at /swagger/json
// with ENABLE_OPENAPI=true (signed in as an admin). Only the endpoints listed
// in scripts/api-endpoints.json are kept: those a Banana Gold member's API key
// can call. Their summaries, descriptions and tags come from that file too.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC_PATH = "api-reference/openapi.json";
const API_URL = "https://api.bananasplit.net";

const [, , sourcePath] = process.argv;
if (!sourcePath) {
  console.error("Usage: node scripts/build-api-spec.mjs <full-openapi.json>");
  process.exit(1);
}

const source = JSON.parse(readFileSync(sourcePath, "utf8"));
const config = JSON.parse(readFileSync(join(root, "scripts/api-endpoints.json"), "utf8"));

const STATUS_TEXT = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No content",
  400: "The request can't be done as sent. The body's `code` and `message` say why.",
  401: "The API key is missing, unknown, revoked or expired.",
  403: "Not allowed. The body's `code` says why, such as `API_KEY_GOLD_REQUIRED` or `API_KEY_NOT_ALLOWED`.",
  404: "Not found, or not yours to see.",
  409: "Conflicts with the current state. The body's `code` and `message` say why.",
  410: "Gone.",
  422: "The request doesn't match the schema.",
  429: "Too many requests. Wait for the seconds in `Retry-After`.",
  500: "Something went wrong on our side.",
  502: "An upstream service failed.",
  503: "Temporarily unavailable.",
};

const UNAUTHORIZED = {
  description: STATUS_TEXT[401],
  content: { "text/plain": { schema: { type: "string", const: "Unauthorized" } } },
};
const TOO_MANY_REQUESTS = {
  description: STATUS_TEXT[429],
  headers: {
    "Retry-After": { description: "Seconds to wait before trying again.", schema: { type: "integer" } },
  },
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          code: { type: "string", enum: ["RATE_LIMIT_EXCEEDED", "API_KEY_DAILY_LIMIT_EXCEEDED"] },
          message: { type: "string" },
          retryAfterSeconds: { type: "number" },
        },
        required: ["code", "message", "retryAfterSeconds"],
      },
    },
  },
};

/** `/expenses/` and `/expenses` are one route: documented without the slash. */
const normalizePath = (path) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
const toOpenApiPath = (path) => normalizePath(path.replace(/:(\w+)/g, "{$1}"));

const sourceOperations = new Map();
for (const [path, item] of Object.entries(source.paths)) {
  for (const [method, operation] of Object.entries(item)) {
    const key = `${method.toUpperCase()} ${normalizePath(path)}`;
    if (!sourceOperations.has(key)) sourceOperations.set(key, operation);
  }
}

/** Fixes what the server's generator emits that isn't valid OpenAPI. */
function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== "object") return value;
  // References to TypeScript types rather than to schemas in the document.
  if (typeof value.$ref === "string" && !value.$ref.startsWith("#/")) {
    return value.$ref === "AsyncGenerator"
      ? { type: "string", description: "A stream of server-sent events." }
      : { type: "object" };
  }
  if (value.type === "Date") {
    const { type: _type, ...rest } = value;
    return { ...clean(rest), type: "string", format: "date-time" };
  }
  // File fields: `default: "File"` and the size and kind checks aren't OpenAPI.
  const fileChecks = value.format === "binary" ? ["default", "maxSize", "extension"] : [];
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !fileChecks.includes(key))
      .map(([key, inner]) => [key, clean(inner)]),
  );
}

function describeParams(operation, params = {}) {
  const described = new Set();
  for (const parameter of operation.parameters ?? []) {
    if (params[parameter.name]) {
      parameter.description = params[parameter.name];
      described.add(parameter.name);
    }
  }
  // A body's fields, in an object, a list of objects, or each of its variants.
  const objects = (schema) => !schema
    ? []
    : [
        ...(schema.properties ? [schema.properties] : []),
        ...objects(schema.items),
        ...[...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap(objects),
      ];
  for (const content of Object.values(operation.requestBody?.content ?? {})) {
    for (const properties of objects(content.schema)) {
      for (const [name, schema] of Object.entries(properties)) {
        if (params[name]) {
          schema.description = params[name];
          described.add(name);
        }
      }
    }
  }
  return Object.keys(params).filter((name) => !described.has(name));
}

/**
 * The server lists every body under JSON, form and multipart. Keeps the ones
 * the endpoint takes: multipart when it uploads a file (a `binary` field, or
 * the fields in `files`), JSON otherwise, or the types in `bodyTypes`. Drops
 * the app's own fields listed in `omit`.
 */
function shapeBody(requestBody, endpoint, key, problems) {
  const content = requestBody.content ?? {};
  const json = JSON.stringify(content);
  const types = endpoint.bodyTypes
    ?? (json.includes('"format":"binary"') || endpoint.files ? ["multipart/form-data"] : ["application/json"]);
  for (const type of types) {
    if (!content[type]) problems.push(`No ${type} body on ${key}`);
  }
  requestBody.content = Object.fromEntries(types.filter((type) => content[type]).map((type) => [type, content[type]]));

  for (const { schema } of Object.values(requestBody.content)) {
    for (const object of [schema, schema?.items, ...(schema?.anyOf ?? [])].filter(Boolean)) {
      for (const name of endpoint.omit ?? []) {
        if (!object.properties?.[name]) continue;
        delete object.properties[name];
        object.required = object.required?.filter((field) => field !== name);
      }
      for (const name of endpoint.files ?? []) {
        if (object.properties?.[name]) Object.assign(object.properties[name], { type: "string", format: "binary" });
      }
    }
  }
}

const paths = {};
const problems = [];
const tagNames = config.tags.map(({ name }) => name);

for (const endpoint of config.endpoints) {
  const path = toOpenApiPath(endpoint.path);
  const key = `${endpoint.method} ${path}`;
  const found = sourceOperations.get(key);
  if (!found) {
    problems.push(`Not in the source document: ${key}`);
    continue;
  }
  if (!tagNames.includes(endpoint.tag)) problems.push(`Unknown tag for ${key}: ${endpoint.tag}`);

  const operation = clean(structuredClone(found));
  operation.summary = endpoint.summary;
  operation.description = endpoint.description;
  operation.tags = [endpoint.tag];
  if (endpoint.public) operation.security = [];
  // A body the server doesn't describe can be given in the endpoint's entry.
  if (endpoint.requestBody) operation.requestBody = endpoint.requestBody;
  else if (operation.requestBody) shapeBody(operation.requestBody, endpoint, key, problems);
  const unused = describeParams(operation, endpoint.params);
  if (unused.length > 0) problems.push(`No such parameters on ${key}: ${unused.join(", ")}`);

  const responses = operation.responses ?? {};
  for (const [status, response] of Object.entries(responses)) {
    if (STATUS_TEXT[status]) response.description = STATUS_TEXT[status];
  }
  if (!endpoint.public) {
    responses[401] = UNAUTHORIZED;
    responses[429] = TOO_MANY_REQUESTS;
  }
  operation.responses = Object.fromEntries(
    Object.entries(responses).sort(([a], [b]) => Number(a) - Number(b)),
  );

  paths[path] ??= {};
  paths[path][endpoint.method.toLowerCase()] = operation;
}

// Only the shared schemas the kept endpoints point to.
const schemas = {};
const pending = [JSON.stringify(paths)];
while (pending.length > 0) {
  for (const [, name] of pending.pop().matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
    if (schemas[name] || !source.components?.schemas?.[name]) continue;
    schemas[name] = clean(source.components.schemas[name]);
    pending.push(JSON.stringify(schemas[name]));
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

const spec = {
  openapi: "3.1.0",
  info: {
    title: "BananaSplit API",
    version: "1.0.0",
    description: "Call BananaSplit as yourself with an API key, a Banana Gold feature.",
  },
  servers: [{ url: API_URL }],
  security: [{ apiKey: [] }],
  tags: config.tags,
  paths,
  components: {
    ...(Object.keys(schemas).length > 0 && { schemas }),
    securitySchemes: {
      apiKey: {
        type: "apiKey",
        in: "header",
        name: "x-api-key",
        description: "Your API key, `bsk_` and 64 letters. Create one in the BananaSplit app.",
      },
    },
  },
};
writeFileSync(join(root, SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);

// The API reference tab: its first group (the guides) stays, and a group per
// tag lists the endpoints in the order of scripts/api-endpoints.json.
const docsPath = join(root, "docs.json");
const docs = JSON.parse(readFileSync(docsPath, "utf8"));
const tab = docs.navigation.tabs.find(({ tab }) => tab === config.tab);
if (!tab) {
  console.error(`No "${config.tab}" tab in docs.json`);
  process.exit(1);
}
tab.groups = [
  tab.groups[0],
  ...config.tags.map(({ name }) => ({
    group: name,
    openapi: `/${SPEC_PATH}`,
    pages: config.endpoints
      .filter(({ tag }) => tag === name)
      .map(({ method, path }) => `${method} ${toOpenApiPath(path)}`),
  })),
];
writeFileSync(docsPath, `${JSON.stringify(docs, null, 2)}\n`);

console.log(`${config.endpoints.length} endpoints in ${config.tags.length} groups → ${SPEC_PATH}`);
