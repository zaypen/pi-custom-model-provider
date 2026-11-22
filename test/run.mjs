// Exercise the extension's registration and refresh paths against a stub pi.
// Run from the repo root:  node --experimental-strip-types test/run.mjs
import { readFileSync } from "node:fs";
import ext from "../extensions/index.ts";

const providers = new Map();
const commands = new Map();
const pi = {
  registerProvider(id, config) { providers.set(id, config); },
  registerCommand(name, options) { commands.set(name, options); },
  registerFlag() {},
  registerShortcut() {},
};

async function main() {
  await ext(pi);

  const ids = [...providers.keys()].sort();
  console.log("registered providers:", ids.join(", "));
  if (!ids.includes("bifrost") || !ids.includes("local")) throw new Error("expected bifrost and local to register");

  const bifrost = providers.get("bifrost");
  console.log("bifrost seed models:", bifrost.models.length, "| api:", bifrost.api, "| apiKey leaked:", bifrost.apiKey !== undefined);
  if (bifrost.apiKey !== undefined) throw new Error("must not pass apiKey, /login keys would be overridden");
  if (typeof bifrost.refreshModels !== "function") throw new Error("refreshModels missing");

  // Live refresh with a credential handed in by Pi.
  const live = await bifrost.refreshModels({
    credential: { type: "api_key", key: bifrostSeedKey() },
    signal: AbortSignal.timeout(5000),
    allowNetwork: true,
  });
  const extra = live.find((m) => m.id === "llama-cpp/qwen3.8-27b-abliterated");
  const templated = live.find((m) => m.id === "volces/glm-5.3");
  console.log("refreshModels returned:", live.length, "| discovered-only defaults:", extra?.contextWindow, extra?.maxTokens, "| template kept:", templated?.contextWindow);
  if (!extra || extra.contextWindow !== 128000) throw new Error("discovered model should get default context window");
  if (!templated || templated.contextWindow === 128000) throw new Error("models.json template must win over the default");

  // Offline initialization must not touch the network.
  const offline = await bifrost.refreshModels({ signal: AbortSignal.timeout(1000), allowNetwork: false });
  console.log("offline refresh returned:", offline.length);
  if (offline.length !== live.length) throw new Error("offline refresh changed the catalog");

  // Keyless provider: keeps templates, reports no key.
  providers.get("local").seedKey = undefined;
  const keyless = await providers.get("local").refreshModels({ signal: AbortSignal.timeout(1000), allowNetwork: true, credential: undefined });
  console.log("keyless local returned:", keyless.length);
  if (keyless.length !== providers.get("local").models.length) throw new Error("keyless refresh should equal templates");

  // /custom-models handler.
  const notify = [];
  const handler = commands.get("custom-models")?.handler;
  if (!handler) throw new Error("custom-models command not registered");
  await handler("status", { ui: { notify: (m) => notify.push(m) }, signal: AbortSignal.timeout(8000), hasUI: true });
  await handler("", { ui: { notify: (m) => notify.push(m) }, signal: AbortSignal.timeout(8000), hasUI: true });
  console.log("--- notifications ---");
  for (const n of notify) console.log(n);
}

function bifrostSeedKey() {
  const auth = JSON.parse(readFileSync(process.env.HOME + "/.pi/agent/auth.json", "utf8"));
  const key = auth.bifrost?.key;
  if (!key) throw new Error("no bifrost key in auth.json, cannot run the live test");
  return key;
}

main().then(() => console.log("OK")).catch((error) => { console.error("FAIL:", error.message); process.exitCode = 1; });
