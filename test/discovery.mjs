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
// Capture of OpenRouter's GET /api/v1/models, 2026-12-02. Bifrost's
// schemas.Model Architecture mirrors this shape, so the modality mapping is
// tested against a real emitter of it rather than only hand-written fixtures.
const orouterCatalog = JSON.parse(readFileSync(join(fixtures, "orouter-models.json"), "utf8"));

const calls = [];
let networkDown = false;
globalThis.fetch = async (url, options) => {
  const target = String(url);
  calls.push({ url: target, headers: options?.headers });
  if (networkDown) throw new Error("fixture network down");
  if (target.startsWith("https://bifrost.test/v1/")) return jsonResponse(bifrostCatalog);
  if (target.startsWith("https://mixed.test/v1/")) return jsonResponse(mixedCatalog);
  if (target.startsWith("https://orouter.test/v1/")) return jsonResponse(orouterCatalog);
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
  ["bifrost", "keyless", "mixed", "orouter"],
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
  "arch/text-image",
  "arch/text-only",
  "arch/legacy-string",
  "arch/audio-only",
  "raw/modalities",
  "template/wins",
  "reasoning/mandatory",
  "reasoning/efforts",
  "reasoning/off",
  "reasoning/empty",
  "reasoning/bool",
  "reasoning/boolfalse",
  "reasoning/unsupported",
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

// --- input modalities come from the endpoint, never guessed -----------------
assert.deepEqual(mixed.get("arch/text-image").input, ["text", "image"], "bifrost/OpenRouter architecture shape");
assert.equal(mixed.get("arch/text-image").contextWindow, 128000, "an architecture-only entry has no context window");
assert.deepEqual(mixed.get("arch/legacy-string").input, ["text", "image"], "modality string \"text+image\" is enough");
assert.deepEqual(mixed.get("raw/modalities").input, ["text", "image"], "raw upstream modalities.input; video is dropped, not guessed");
assert.deepEqual(mixed.get("arch/audio-only").input, ["text"], "audio is not a Pi input modality");
assert.deepEqual(mixed.get("template/wins").input, ["text"], "models.json input wins over endpoint image input");
assert.deepEqual(mixed.get("arch/text-only").input, ["text", "image"], "models.json input wins the other way too");
assert.equal(mixed.get("arch/text-image").reasoning, false, "image input never implies reasoning");
assert.equal(mixed.get("raw/modalities").reasoning, false, "and the same for the raw shape");
assert.deepEqual(mixed.get("bare/string/id").input, ["text"], "a bare string entry stays text-only");

// --- reasoning comes from the endpoint, and only from a real claim ----------
assert.equal(mixed.get("reasoning/mandatory").reasoning, true, "mandatory + default_enabled");
assert.equal(mixed.get("reasoning/efforts").reasoning, true, "supported_efforts is a claim even with both booleans false");
assert.equal(mixed.get("reasoning/unsupported").reasoning, true, "a provider-local `supported: true` counts");
assert.equal(mixed.get("reasoning/bool").reasoning, true, "a bare boolean true");
assert.equal(mixed.get("reasoning/off").reasoning, true, "an object with every flag false still claims the capability — the flags are defaults, not existence");
assert.equal(mixed.get("reasoning/boolfalse").reasoning, false, "a bare boolean false");
assert.equal(mixed.get("reasoning/empty").reasoning, false, "{} claims nothing, so the text-only default stands");
assert.equal(mixed.get("string/numbers").reasoning, true, "models.json reasoning wins over an endpoint object claiming every flag false");
assert.equal(mixed.get("only/max-input").reasoning, false, "no reasoning field, so the default stands");

// --- a real catalog emitting the architecture shape Bifrost mirrors ---------
const orouter = modelsOf("orouter");
assert.deepEqual(
  [...orouter.keys()],
  [
    "z-ai/glm-5.4",
    "amazon/ergo-1.0",
    "scaledown/toolcall:free",
    "~google/gemini-hydrogen-latest",
    "mistralai/pixtral-large-2502",
    "google/gemma-4-26b-a4b-it:free",
  ],
  "a provider with no models.json entries registers from the endpoint alone",
);
const glm54 = orouter.get("z-ai/glm-5.4");
assert.deepEqual(glm54.input, ["text", "image"], "the modality string carries video; Pi has no video input");
assert.equal(glm54.contextWindow, 1048576, "context_length from the real catalog");
assert.deepEqual(glm54.cost, { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }, "real per-token pricing scaled to USD/MTok");
assert.equal(glm54.reasoning, true, "the real catalog sends a reasoning object for models that support it");
assert.deepEqual(orouter.get("amazon/ergo-1.0").input, ["text"], "a text to text modality string stays text-only");
assert.deepEqual(orouter.get("~google/gemini-hydrogen-latest").input, ["text", "image"], "audio/file/video dropped, image kept");
assert.equal(orouter.get("~google/gemini-hydrogen-latest").maxTokens, 8192, "no max_output_tokens in the entry, so the default stands");
assert.deepEqual(
  orouter.get("~google/gemini-hydrogen-latest").cost,
  { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0.083333 },
  "only the four Pi price fields are read; image/audio/web_search pricing is ignored",
);
// The capability-vs-default distinction is what the real catalog decides:
// these two omit `reasoning` entirely, this one sends an object whose flags are
// both false, and only the last two differ in whether reasoning starts on.
assert.equal(orouter.get("amazon/ergo-1.0").reasoning, true, "mandatory + default_enabled");
assert.equal(orouter.get("~google/gemini-hydrogen-latest").reasoning, true, "efforts without default_enabled");
assert.equal(orouter.get("google/gemma-4-26b-a4b-it:free").reasoning, true, "object with both flags false still claims the capability");
assert.equal(orouter.get("mistralai/pixtral-large-2502").reasoning, false, "the field is omitted entirely for models without reasoning");
assert.equal(orouter.get("scaledown/toolcall:free").reasoning, false, "and the same for the free variant");
assert.deepEqual(orouter.get("google/gemma-4-26b-a4b-it:free").input, ["text", "image"], "video dropped from a real image-capable entry");
assert.equal(orouter.get("google/gemma-4-26b-a4b-it:free").contextWindow, 262144, "its own context_length, not the 128000 default");
assert.deepEqual(orouter.get("google/gemma-4-26b-a4b-it:free").cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "a :free entry priced \"0\" is not a price");
assert.deepEqual(orouter.get("mistralai/pixtral-large-2502").input, ["text", "image"], "text+image from the real modality string");
assert.deepEqual(orouter.get("mistralai/pixtral-large-2502").cost, { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 }, "per-token pricing scaled to USD/MTok");
assert.equal(orouter.get("mistralai/pixtral-large-2502").maxTokens, 8192, "max_output_tokens absent, so the default stands");
assert.deepEqual(orouter.get("scaledown/toolcall:free").input, ["text"], "text to text stays text-only");
assert.equal(orouter.get("scaledown/toolcall:free").contextWindow, 1000000, "context_length from the real catalog");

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

// --- the fetch budget is a per-process knob ---------------------------------
// The budget is a module-level constant, so this needs a fresh instance of the
// extension with the env var already set, and a fetch that honours the abort
// signal — a stub that ignores it would "succeed" after 5s and prove nothing.
process.env.PI_CUSTOM_MODELS_TIMEOUT_MS = "20";
{
  const slowStub = stubPi();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_url, options) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse(mixedCatalog)), 5000);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(options.signal.reason ?? new Error("aborted"));
      });
    });
  const slowExt = (await import(`../extensions/index.ts?budget=${process.env.PI_CUSTOM_MODELS_TIMEOUT_MS}`)).default;
  await slowExt(slowStub.pi);
  globalThis.fetch = realFetch;
  assert.deepEqual(
    slowStub.registered.get("mixed").models.map((model) => model.id),
    ["only/max-input", "string/numbers", "template/wins", "arch/text-only"],
    "a catalog slower than the budget registers models.json entries only",
  );
  assert.match(slowStub.registered.get("mixed").models[0].contextWindow.toString(), /^\d+$/, "fallback still yields usable models");
  delete process.env.PI_CUSTOM_MODELS_TIMEOUT_MS;
}

console.log(`OK  ${bifrostModels.size} bifrost models, ${calls.length} fetches`);
