# Changelog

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
