/**
 * Discover models for the OpenAI-compatible providers already declared in
 * ~/.pi/agent/models.json, and keep the live catalog in sync.
 *
 * No new config file: the `providers` section of models.json is the source of
 * truth. Fetched ids are merged with the models.json entries, so hand-set
 * context windows, costs, and reasoning flags survive a refresh.
 *
 * Two discovery paths, because Pi only calls `refreshModels` during model
 * refresh, not during normal startup:
 *   - a startup fetch seeds `models`, so the catalog is visible to normal
 *     startup and to `pi --list-models`
 *   - `refreshModels` answers live refreshes with the provider's effective
 *     credential, which is the one stored by `/login`
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const AUTH_PATH = join(AGENT_DIR, "auth.json");
const MODELS_PATH = join(AGENT_DIR, "models.json");
const FETCH_TIMEOUT_MS = 3000;
const SUPPORTED_API = "openai-completions";
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 8192;

interface ModelTemplate {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
}

interface AuthEntry {
  type?: string;
  key?: string;
}

interface ProviderConfig {
  name?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models?: ModelTemplate[];
}

interface Target {
  id: string;
  name: string;
  baseUrl: string;
  /** Key used for the startup seed fetch; live refreshes use the effective credential. */
  seedKey: string | undefined;
  keySource: "auth.json" | "models.json" | "none";
  headers?: Record<string, string>;
  templates: ModelTemplate[];
}

interface ModelProviderConfig {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
}

/** Per-target state kept for the status command and for failed refreshes. */
interface TargetState {
  target: Target;
  models: ModelProviderConfig[];
  fetched: number;
  /** true when `models` came from the endpoint rather than only from models.json. */
  discovered: boolean;
  error?: string;
  lastRefresh: "startup" | "refreshModels" | "command" | "-";
}

function readJsonFile<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function expandEnv(value: string): string {
  return value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_match, name: string) => process.env[name] ?? "");
}

/**
 * Resolve a key the same way Pi does, but only what is readable without Pi's
 * credential store: auth.json first, then the models.json value.
 */
function resolveSeedKey(config: ProviderConfig, stored: AuthEntry | undefined): { key: string | undefined; source: Target["keySource"] } {
  if (stored?.type === "api_key" && stored.key) return { key: stored.key, source: "auth.json" };
  const configured = expandEnv(config.apiKey ?? "");
  return configured ? { key: configured, source: "models.json" } : { key: undefined, source: "none" };
}

function collectTargets(): Target[] {
  const auth = readJsonFile<Record<string, AuthEntry>>(AUTH_PATH, {});
  const providers = readJsonFile<{ providers?: Record<string, ProviderConfig> }>(MODELS_PATH, {}).providers ?? {};
  const targets: Target[] = [];
  for (const [id, config] of Object.entries(providers)) {
    if ((config.api ?? SUPPORTED_API) !== SUPPORTED_API || !config.baseUrl) continue;
    const { key, source } = resolveSeedKey(config, auth[id]);
    targets.push({
      id,
      name: config.name ?? id,
      baseUrl: config.baseUrl,
      seedKey: key,
      keySource: source,
      headers: config.headers,
      templates: config.models ?? [],
    });
  }
  return targets;
}

/** GET {baseUrl}/models, tolerating `data`, bare arrays, and catalogs under `models`. */
async function fetchModelIds(url: string, key: string | undefined, headers: Record<string, string> | undefined, signal: AbortSignal): Promise<string[]> {
  const auth = key ? { Authorization: `Bearer ${key}` } : {};
  const response = await fetch(url, { headers: { ...headers, ...auth }, signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text().catch(() => "")).slice(0, 120)}`);
  const payload = (await response.json()) as unknown;
  const entries = Array.isArray(payload)
    ? payload
    : ((payload as { data?: unknown[]; models?: unknown[] })?.data ??
      (payload as { models?: unknown[] })?.models ??
      []);
  return entries
    .map((entry) => (typeof entry === "string" ? entry : (entry as { id?: unknown })?.id))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function buildModel(id: string, template: ModelTemplate | undefined): ModelProviderConfig {
  return {
    id,
    name: template?.name ?? id,
    ...(template?.api ? { api: template.api } : {}),
    ...(template?.baseUrl ? { baseUrl: template.baseUrl } : {}),
    reasoning: template?.reasoning ?? false,
    input: template?.input ?? ["text"],
    cost: template?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: template?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: template?.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}

/** Fetched ids win on presence, models.json entries win on metadata. */
function mergeModels(ids: string[], templates: ModelTemplate[]): ModelProviderConfig[] {
  const byId = new Map(templates.map((template) => [template.id, template]));
  const fetched = new Set(ids);
  const kept = templates.filter((template) => !fetched.has(template.id)).map((template) => buildModel(template.id, template));
  return [...ids.map((id) => buildModel(id, byId.get(id))), ...kept];
}

function withTimeout(signal: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return AbortSignal.any([signal, timeout]);
}

/** Ask the endpoint for ids, or keep the previous list when it will not answer. */
async function discover(state: TargetState, source: TargetState["lastRefresh"], key: string | undefined, signal: AbortSignal): Promise<void> {
  const url = `${state.target.baseUrl.replace(/\/+$/, "")}/models`;
  state.lastRefresh = source;
  if (!key) {
    state.error = `no API key (auth.json: ${state.target.keySource})`;
    state.models = mergeModels([], state.target.templates);
    state.discovered = false;
    return;
  }
  try {
    const ids = await fetchModelIds(url, key, state.target.headers, withTimeout(signal));
    state.models = mergeModels(ids, state.target.templates);
    state.fetched = ids.length;
    state.discovered = true;
    state.error = undefined;
  } catch (error) {
    state.error = (error as Error).message.slice(0, 160);
    state.models = mergeModels(state.discovered ? state.models.map((model) => model.id) : [], state.target.templates);
  }
}

function register(pi: ExtensionAPI, state: TargetState): void {
  const { target } = state;
  pi.registerProvider(target.id, {
    name: target.name,
    baseUrl: target.baseUrl,
    api: SUPPORTED_API,
    ...(target.headers ? { headers: target.headers } : {}),
    models: state.models,
    async refreshModels(context) {
      // Offline/cache-only initialization: keep what is already known.
      if (context.allowNetwork === false) return state.models;
      const credential = context.credential as { type?: string; key?: string } | undefined;
      const key = credential?.key ?? target.seedKey;
      await discover(state, "refreshModels", key, context.signal);
      return state.models;
    },
  });
}

function formatStates(states: TargetState[]): string {
  if (!states.length) return "no OpenAI-compatible providers with baseUrl in models.json";
  return states
    .map((state) =>
      state.error
        ? `${state.target.id}: ${state.fetched} discovered, last error: ${state.error}`
        : `${state.target.id}: ${state.models.length} models (${state.fetched} from endpoint, key ${state.target.keySource})`,
    )
    .join("\n");
}

export default async function (pi: ExtensionAPI) {
  const states: TargetState[] = [];
  for (const target of collectTargets()) states.push({ target, models: [], fetched: 0, discovered: false, lastRefresh: "-" });

  if (!process.env.PI_OFFLINE) {
    await Promise.all(states.map((state) => discover(state, "startup", state.target.seedKey, AbortSignal.timeout(FETCH_TIMEOUT_MS))));
  } else {
    for (const state of states) state.models = mergeModels([], state.target.templates);
  }
  for (const state of states) register(pi, state);

  pi.registerCommand("custom-models", {
    description: "Show or re-fetch models from custom OpenAI-compatible providers",
    handler: async (args, ctx) => {
      if (args.trim().toLowerCase().startsWith("status")) {
        ctx.ui.notify(formatStates(states), "info");
        return;
      }
      await Promise.all(
        states.map((state) =>
          discover(state, "command", state.target.seedKey, ctx.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS)),
        ),
      );
      for (const state of states) register(pi, state);
      ctx.ui.notify(formatStates(states), states.some((state) => state.error) ? "warning" : "info");
    },
  });
}
