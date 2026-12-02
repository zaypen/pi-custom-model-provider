# Changelog

## 0.1.3 - 2026-12-02

Input modality now comes from the endpoint catalog instead of a model-name table.

- A catalog entry's `architecture.input_modalities`, `architecture.modality`
  (e.g. `"text+image+video->text"`), or `modalities.input` now sets the model's
  `input`. Modalities Pi cannot express (`video`, `audio`, `file`) are dropped
  rather than folded into `text`/`image`, and an entry without modality data
  stays text-only.
- `models.json` still wins the `input` field in both directions: it can narrow an
  image-capable endpoint entry to `text`, or widen a text-only one to
  `["text", "image"]`.
- `reasoning` is now read from the entry as well: a recognised
  `reasoning` object (`mandatory`, `default_enabled`, `supported_efforts`,
  `default_effort`) or a boolean sets Pi's `reasoning`. An object is a
  capability claim, so `{"mandatory":false,"default_enabled":false}` means
  "supports reasoning, starts without it", matching OpenRouter's catalog, which
  omits the field entirely for models without reasoning. `{}` or `null` claims
  nothing. `supported_parameters` listing `reasoning` is still not read — it is
  a list of accepted request parameters.
- `test/fixtures/orouter-models.json`: a capture of OpenRouter's
  `GET /api/v1/models`, which emits the `architecture` shape Bifrost's
  `schemas.Model` mirrors, so the mapping is tested against a real emitter.

### Fixed

- Discovery no longer gives up at 3 seconds. A gateway that proxies a remote
  provider's model list live — measured at 3.6-7.4s for a Bifrost aggregate once
  `openrouter` was added — tripped the fixed cap and silently registered
  `models.json` entries only, losing every endpoint number. The budget is now 8s
  and configurable through `PI_CUSTOM_MODELS_TIMEOUT_MS`.

## 0.1.2 - 2026-12-01

Discovered models keep the numbers their endpoint catalog entry carries instead
of always getting the defaults, which made a gateway reporting 1048576 look
like a 128k model.

- For models that `models.json` does not describe, `context_length` (or
  `max_input_tokens`) is the context window, `max_output_tokens` the max tokens,
  and `pricing` the cost, scaled from USD per token to USD per million tokens.
- `models.json` still wins field by field; `reasoning` and `input` are still only
  ever set there.
- Non-positive and non-numeric endpoint numbers are treated as absent.
- `/custom-models status` also reports how many discovered models brought a
  context window.
- `test/discovery.mjs`: hermetic discovery test with fixture `models.json`,
  `auth.json`, endpoint catalogs, and a stubbed `fetch`.

## 0.1.1 - 2026-11-22

Re-release. `0.1.0`'s metadata reached the registry but its tarball did not, so
installing it from a clean cache failed. No behaviour change.

## 0.1.0 - 2026-11-22

First release.

- Discovers models at startup from every `openai-completions` provider with a
  `baseUrl` in `models.json`.
- Implements `refreshModels` so Pi's own model refresh re-reads the endpoint
  with the credential it resolved.
- `/custom-models` re-fetches, `/custom-models status` reports counts and key
  source.
- `PI_OFFLINE` skips the startup fetch.
