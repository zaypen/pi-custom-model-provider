// Hermetic discovery test: fixture agent dir + stubbed fetch, no live endpoint.
// Run from the repo root:  node --experimental-strip-types test/discovery.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");
// Read before the extension imports: AGENT_DIR is a module-level constant.
process.env.PI_CODING_AGENT_DIR = join(fixtures, "agent");

const bifrostCatalog = JSON.parse(readFileSync(join(fixtures, "bifrost-models.json"), "utf8"));
const mixedCatalog = JSON.parse(readFileSync(join(fixtures, "mixed-models.json"), "utf8"));

const calls = [];
let networkDown = false;
globalThis.fetch = async (url, options) => {
  const target = String(url);
  calls.push({ url: target, headers: options?.headers });
  if (networkDown) throw new Error("fixture network down");
  if (target.startsWith("https://bifrost.test/v1/")) return jsonResponse(bifrostCatalog);
  if (target.startsWith("https://mixed.test/v1/")) return jsonResponse(mixedCatalog);
  throw new Error(`unexpected fetch: ${target}`);
};

function jsonResponse(body) {
  return { ok: true, json: async () => body, text: async () => JSON.stringify(body) };
}

function stubPi() {
  const registered = new Map();
  return {
    registered,
    pi: {
      registerProvider: (id, config) => registered.set(id, config),
      registerCommand: () => {},
      registerFlag: () => {},
      registerShortcut: () => {},
    },
  };
}

const ext = (await import("../extensions/index.ts")).default;
const { registered, pi } = stubPi();
await ext(pi);

const modelsOf = (id) => new Map(registered.get(id).models.map((model) => [model.id, model]));
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// --- registration -----------------------------------------------------------
assert.deepEqual(
  [...registered.keys()].sort(),
  ["bifrost", "keyless", "mixed"],
  "only openai-completions providers with a baseUrl are discovered",
);
const bifrost = registered.get("bifrost");
assert.equal(bifrost.apiKey, undefined, "must not pass apiKey, /login keys would be overridden");
assert.equal(bifrost.baseUrl, "https://bifrost.test/v1");
assert.equal(bifrost.api, "openai-completions");
assert.equal(typeof bifrost.refreshModels, "function", "refreshModels missing");

const bifrostModels = modelsOf("bifrost");
assert.equal(bifrostModels.size, 18, "17 endpoint ids plus the one template the endpoint does not return");

// --- the endpoint supplies the numbers Pi cannot guess ----------------------
const flash = bifrostModels.get("deepseek/deepseek-flash");
assert.equal(flash.contextWindow, 1048576, "context_length from the endpoint, not the 128000 default");
assert.equal(flash.maxTokens, 393216, "max_output_tokens from the endpoint, not the 8192 default");
assert.deepEqual(flash.cost, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }, "per-token pricing scaled to USD/MTok");
assert.equal(flash.reasoning, false, "the endpoint catalog says nothing about reasoning");
assert.deepEqual(flash.input, ["text"], "input stays text-only unless models.json says otherwise");
assert.equal(flash.name, "deepseek/deepseek-flash", "no template name, so the id is the name");

const spark = bifrostModels.get("spark/qwen3.8-flash-next");
assert.equal(spark.contextWindow, 262144, "the model this session runs on must not sit at 128000");
assert.equal(spark.maxTokens, 8192, "no max_output_tokens on the endpoint, so the default stands");
assert.deepEqual(spark.cost, ZERO, "an empty pricing object is not a cost");
assert.equal(bifrostModels.get("llama-cpp/qwen3.8-27b").contextWindow, 122880);
assert.equal(bifrostModels.get("miaoss/gpt-6-luna").contextWindow, 128000, "an entry with no metadata keeps the default");

// --- models.json wins field by field ---------------------------------------
const glm = bifrostModels.get("volces/glm-5.3");
assert.equal(glm.contextWindow, 200000, "hand-set context window wins over context_length");
assert.equal(glm.maxTokens, 64000);
assert.deepEqual(glm.cost, { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 });
assert.equal(glm.reasoning, true);
assert.deepEqual(glm.input, ["text", "image"]);
assert.equal(glm.name, "GLM 5.3 hand set");

const handOnly = bifrostModels.get("hand.only/model");
assert.equal(handOnly.contextWindow, 32768, "a template the endpoint does not return stays registered");
assert.equal(handOnly.maxTokens, 4096);

// --- malformed and partial endpoint metadata -------------------------------
const mixed = modelsOf("mixed");
assert.deepEqual([...mixed.keys()], [
  "bare/string/id",
  "only/max-input",
  "zero/context",
  "no/metadata",
  "string/numbers",
  "hand/only-template",
], "entries without an id are dropped, catalog under `models` and bare strings are tolerated");
assert.equal(mixed.get("bare/string/id").contextWindow, 128000, "a bare string entry has no metadata");
assert.equal(mixed.get("only/max-input").contextWindow, 12345, "models.json wins over max_input_tokens");
assert.equal(mixed.get("only/max-input").maxTokens, 8192, "neither source has max_output_tokens");
assert.equal(mixed.get("zero/context").contextWindow, 128000, "a zero context_length is not a context window");
assert.equal(mixed.get("zero/context").maxTokens, 8192, "a negative max_output_tokens is ignored");
assert.deepEqual(mixed.get("zero/context").cost, { input: 0.5, output: 0, cacheRead: 0, cacheWrite: 0 });
assert.equal(mixed.get("string/numbers").contextWindow, 8192, "numeric strings are accepted");
assert.equal(mixed.get("string/numbers").maxTokens, 1024);
assert.deepEqual(mixed.get("string/numbers").cost, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 });
assert.equal(mixed.get("string/numbers").reasoning, true, "the template field survives endpoint metadata");
assert.equal(mixed.get("hand/only-template").contextWindow, 4096, "endpoint context fills a template gap");

const keyless = modelsOf("keyless");
assert.deepEqual([...keyless.keys()], ["keyless.only/model"], "no key means templates only");
assert.equal(keyless.get("keyless.only/model").contextWindow, 128000);

// --- credentials ------------------------------------------------------------
const seedCall = calls.find((call) => call.url === "https://bifrost.test/v1/models");
assert.equal(seedCall.headers.Authorization, "Bearer fixture-key-bifrost", "the auth.json key seeds the startup fetch");
assert.equal(calls.filter((call) => call.url.includes("keyless.test")).length, 0, "no key means no request");

const live = await bifrost.refreshModels({
  credential: { type: "api_key", key: "credential-key" },
  allowNetwork: true,
  signal: AbortSignal.timeout(5000),
});
assert.equal(calls.at(-1).url, "https://bifrost.test/v1/models");
assert.equal(calls.at(-1).headers.Authorization, "Bearer credential-key", "live refresh uses the credential Pi resolved");
assert.equal(new Map(live.map((model) => [model.id, model])).get("spark/qwen3.8-flash-next").contextWindow, 262144);

const offline = await bifrost.refreshModels({ allowNetwork: false, signal: AbortSignal.timeout(1000) });
assert.equal(offline.length, live.length, "offline refresh changed the catalog");
assert.equal(calls.at(-1).url, "https://bifrost.test/v1/models", "offline refresh must not fetch");

networkDown = true;
const afterFailure = await bifrost.refreshModels({
  credential: { type: "api_key", key: "fixture-key-bifrost" },
  allowNetwork: true,
  signal: AbortSignal.timeout(1000),
});
assert.equal(afterFailure.length, live.length, "a failed refresh keeps the catalog");
assert.equal(
  new Map(afterFailure.map((model) => [model.id, model])).get("spark/qwen3.8-flash-next").contextWindow,
  262144,
  "a failed refresh keeps the endpoint metadata it already had",
);
networkDown = false;

// --- PI_OFFLINE -------------------------------------------------------------
process.env.PI_OFFLINE = "1";
const beforeOffline = calls.length;
const offlineStub = stubPi();
await ext(offlineStub.pi);
assert.equal(calls.length, beforeOffline, "PI_OFFLINE must not fetch");
assert.deepEqual(
  offlineStub.registered.get("bifrost").models.map((model) => model.id),
  ["volces/glm-5.3", "hand.only/model"],
  "PI_OFFLINE registers models.json entries only",
);
delete process.env.PI_OFFLINE;

console.log(`OK  ${bifrostModels.size} bifrost models, ${calls.length} fetches`);
