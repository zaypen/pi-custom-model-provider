# Changelog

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
