/**
 * Discover models for the OpenAI-compatible providers already declared in
 * ~/.pi/agent/models.json, and keep the live catalog in sync.
 *
 * No new config file: the `providers` section of models.json is the source of
 * truth. Fetched ids are merged with the models.json entries, so hand-set
 * context windows, costs, and reasoning flags survive a refresh.
 *
 * For models that models.json does not describe, the endpoint's own catalog
 * entry supplies the numbers Pi cannot guess: `context_length` (or
 * `max_input_tokens`) becomes the context window, `max_output_tokens` the max
 * tokens, `pricing` the cost, `architecture`/`modalities` the input modalities,
 * and `reasoning` the reasoning flag. Models.json still wins field by field.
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
/**
 * Per-endpoint budget for the model catalog. A gateway that proxies a remote
 * provider's list live — bifrost calling openrouter.ai measures 3.6-7.4s for
 * the aggregate — blows past the old fixed 3s, and a timed-out discovery
 * silently registers models.json templates only, which loses every endpoint
 * number. So the default is generous and the override is per process.
 */
const FETCH_TIMEOUT_MS = Number(process.env.PI_CUSTOM_MODELS_TIMEOUT_MS) || 8000;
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

/** A catalog entry from `GET {baseUrl}/models`, reduced to what Pi can use. */
interface DiscoveredModel {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: ("text" | "image")[];
  reasoning?: boolean;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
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
  /** Last successful endpoint catalog, kept so a failed refresh keeps its metadata. */
  discoveredModels: DiscoveredModel[];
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

/** Positive number from a JSON number or a numeric string; anything else is absent. */
function positiveNumber(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Endpoints price per token (OpenAI's `/models` convention, `"0.0000003000"`),
 * Pi prices per million tokens, so that entry is 0.3 USD/MTok.
 */
function usdPerMillion(value: unknown): number | undefined {
  const perToken = positiveNumber(value);
  return perToken === undefined ? undefined : Number((perToken * 1_000_000).toFixed(6));
}

function toCost(pricing: unknown): ModelProviderConfig["cost"] | undefined {
  if (!pricing || typeof pricing !== "object") return undefined;
  const fields = pricing as Record<string, unknown>;
  const input = usdPerMillion(fields.prompt);
  const output = usdPerMillion(fields.completion);
  const cacheRead = usdPerMillion(fields.input_cache_read);
  const cacheWrite = usdPerMillion(fields.input_cache_write);
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined;
  return { input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
}

/** Pi models take text and image input; any other modality an endpoint reports is dropped, not guessed. */
const USABLE_MODALITIES = new Set(["text", "image"]);

function usableModalities(values: readonly unknown[]): ("text" | "image")[] | undefined {
  const seen = values
    .filter((value): value is string => typeof value === "string" && USABLE_MODALITIES.has(value.toLowerCase()))
    .map((value) => value.toLowerCase());
  if (!seen.length) return undefined;
  return seen.includes("image") ? ["text", "image"] : ["text"];
}

/**
 * Input modalities from the shapes gateways actually emit. Bifrost normalises
 * to OpenRouter's `architecture` (`input_modalities` array plus a `modality`
 * string like "text+image"), and its pending custom-provider passthrough
 * (maximhq/bifrost#9201) maps a raw upstream `modalities.{input,output}` onto
 * those fields; raw upstream catalogs use `modalities.input` directly.
 */
function toInputModalities(record: Record<string, unknown>): ("text" | "image")[] | undefined {
  const architecture = record.architecture;
  if (architecture && typeof architecture === "object") {
    const fields = architecture as Record<string, unknown>;
    if (Array.isArray(fields.input_modalities)) {
      const modalities = usableModalities(fields.input_modalities);
      if (modalities) return modalities;
    }
    if (typeof fields.modality === "string") return usableModalities(fields.modality.split(/[+,]/));
  }
  const modalities = record.modalities;
  if (Array.isArray(modalities)) return usableModalities(modalities);
  if (modalities && typeof modalities === "object") {
    const input = (modalities as Record<string, unknown>).input;
    return Array.isArray(input) ? usableModalities(input) : undefined;
  }
  return undefined;
}

/**
 * Whether the entry advertises reasoning, from the shapes gateways emit.
 * An object is read as a capability claim, not a default: in OpenRouter's
 * catalog the field is `null` for models without reasoning (`pixtral-large-2502`,
 * `scaledown/toolcall:free` in the fixture) and an object even for models that
 * support it but leave it off (`google/gemma-4-26b-a4b-it:free` →
 * `{"mandatory":false,"default_enabled":false}`). `mandatory` / `default_enabled`
 * say how it starts, not whether it exists. An empty or unrecognised object
 * claims nothing, so the `models.json` template still decides.
 */
function toReasoning(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  const recognised = ["mandatory", "default_enabled", "supported", "default", "enabled", "supported_efforts", "default_effort"];
  return recognised.some((name) => fields[name] !== undefined) ? true : undefined;
}

function toDiscoveredModel(entry: unknown): DiscoveredModel | undefined {
  const record = (typeof entry === "string" ? { id: entry } : entry) as Record<string, unknown> | null | undefined;
  const id = record?.id;
  if (typeof id !== "string" || id.length === 0) return undefined;
  const contextWindow = positiveNumber(record.context_length) ?? positiveNumber(record.max_input_tokens);
  const maxTokens = positiveNumber(record.max_output_tokens);
  const input = toInputModalities(record);
  const reasoning = toReasoning(record.reasoning);
  const cost = toCost(record.pricing);
  return {
    id,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(input ? { input } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cost ? { cost } : {}),
  };
}

/** GET {baseUrl}/models, tolerating `data`, bare arrays, and catalogs under `models`. */
async function fetchModels(url: string, key: string | undefined, headers: Record<string, string> | undefined, signal: AbortSignal): Promise<DiscoveredModel[]> {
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
    .map(toDiscoveredModel)
    .filter((model): model is DiscoveredModel => model !== undefined);
}

function buildModel(
  id: string,
  template: ModelTemplate | undefined,
  discovered: DiscoveredModel | undefined,
): ModelProviderConfig {
  return {
    id,
    name: template?.name ?? id,
    ...(template?.api ? { api: template.api } : {}),
    ...(template?.baseUrl ? { baseUrl: template.baseUrl } : {}),
    reasoning: template?.reasoning ?? discovered?.reasoning ?? false,
    input: template?.input ?? discovered?.input ?? ["text"],
    cost: template?.cost ?? discovered?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: template?.contextWindow ?? discovered?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: template?.maxTokens ?? discovered?.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}

/** Fetched ids win on presence, models.json entries win on metadata field by field. */
function mergeModels(discovered: DiscoveredModel[], templates: ModelTemplate[]): ModelProviderConfig[] {
  const byTemplate = new Map(templates.map((template) => [template.id, template]));
  const byDiscovered = new Map(discovered.map((model) => [model.id, model]));
  const ids = [
    ...discovered.map((model) => model.id),
    ...templates.map((template) => template.id).filter((id) => !byDiscovered.has(id)),
  ];
  return ids.map((id) => buildModel(id, byTemplate.get(id), byDiscovered.get(id)));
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
    state.discoveredModels = [];
    state.discovered = false;
    return;
  }
  try {
    const discovered = await fetchModels(url, key, state.target.headers, withTimeout(signal));
    state.models = mergeModels(discovered, state.target.templates);
    state.discoveredModels = discovered;
    state.fetched = discovered.length;
    state.discovered = true;
    state.error = undefined;
  } catch (error) {
    state.error = (error as Error).message.slice(0, 160);
    state.models = mergeModels(state.discovered ? state.discoveredModels : [], state.target.templates);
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
    .map((state) => {
      const withContext = state.discoveredModels.filter((model) => model.contextWindow !== undefined).length;
      return state.error
        ? `${state.target.id}: ${state.fetched} discovered, last error: ${state.error}`
        : `${state.target.id}: ${state.models.length} models (${state.fetched} from endpoint, ${withContext} with endpoint context window, key ${state.target.keySource})`;
    })
    .join("\n");
}

export default async function (pi: ExtensionAPI) {
  const states: TargetState[] = [];
  for (const target of collectTargets()) {
    states.push({ target, models: [], discoveredModels: [], fetched: 0, discovered: false, lastRefresh: "-" });
  }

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
