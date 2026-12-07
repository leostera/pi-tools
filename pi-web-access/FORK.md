# Web access from pi-tools

The same search, source checking, content fetching, and stored-result retrieval tools, maintained in your pi-tools checkout. This is an attributed fork, not a new search service or a clean-room rewrite. See [UPSTREAM.md](UPSTREAM.md) and [LICENSE](LICENSE).

## Install

From the pi-tools repository root:

```sh
npm ci --ignore-scripts
pi remove npm:pi-web-access
pi install ./pi-web-access
```

Run `/reload` in existing sessions. Do not load both packages: they register the same tools and commands. Pi loads this package's `index.ts` directly; no generated bundle is required for normal Pi use. Run `npm run build --workspace @leostera/pi-web-access` if you need the standalone MCP CLI or compiled bundles.

## Unchanged interfaces

- `web_enable`, `web_search`, `source_check`, `fetch_content`, `get_search_content`.
- Lazy activation, configured tool names, provider selection, curator workflows, commands, and the standalone `pi-web-access-mcp` command.
- Existing `web-search.json` configuration and environment-variable credentials. No personal config or credentials are copied into the repository.
- Existing SSRF/domain/redirect checks and opt-in browser-cookie or hosted-fetch policies.

The [upstream reference](README.md#upstream-reference) describes the full provider and feature set. Its npm installation commands install upstream, not this fork. Existing settings retain their meaning; this migration does not turn on new providers, browser access, local models, or additional paid model calls. Existing provider choices can still incur their normal fees.
