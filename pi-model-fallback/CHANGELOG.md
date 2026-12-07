# Changelog

## [0.6.4] - 2026-12-07

### Fixed

- Ignore quoted numeric error codes such as `"code":"400"` when parsing fallback reasons, matching the documented rule that numeric codes are statuses, not reasons. A `reasons`-scoped rule can no longer be satisfied by a quoted number; digit-leading machine codes such as `2fa_required` still parse as reasons, and a real code relayed beside a numeric one is still used.

## [0.6.3] - 2026-12-04

### Changed

- Refresh `README.md`: add the missing Trusted Publishing badge, add `Quick start`, `Package contents`, `Release` and `Security` sections, state the verified Pi 1.5.0 SDK wave alongside the unchanged Pi 1.1 peer floor, and link the Pi SDK compatibility record. No behaviour, dependency or release-workflow change.

### Fixed

- Preserve the observed HTTP failure status when model error text describes a transport failure such as `Request timed out.` or `ECONNRESET`, so a known `429` keeps its configured rule; without an observed failure the message still infers `503`.
- Preserve the observed HTTP failure status for empty provider responses instead of replacing it with 502.
- Ignore provider cooldown headers that cannot produce a valid expiry so fallback can use another header or the local cooldown.
- Ignore elapsed rate-limit reset timestamps in epoch seconds or milliseconds so a later valid header or the local cooldown can take effect.

## [0.6.2] - 2026-11-13

### Changed

- Move the Pi SDK development and test pins to the 1.5.0 wave. The four `@earendil-works` packages still have to move together, because the `app.*` keybinding ids behind `getKeybindings().matches(data, "app.interrupt")` arrive through a `declare module` augmentation shipped in `pi-coding-agent`. No production code change was needed: `model_fallback_config` keeps a plain JSON Schema built with `Type.Object`, so the 1.5.0 move of tool-argument validation to `@earendil-works/pi-schema` leaves it unchanged, and the extension imports `Type` from `typebox` instead of relying on the re-export `pi-ai` dropped. The smoke verification report is re-recorded against the 1.5.0 host, and `docs/pi-sdk-compatibility.md` records the wave's API surface.

## [0.6.1] - 2026-11-12

### Added

- Separate momentary throttling from an exhausted quota inside the same `429`/`529`. Overload wording (`该模型当前访问量过大`, `temporarily overloaded`, `Too Many Requests`, and unrecognized text) now uses `transientCooldownMs` (10 minutes) instead of the 72-hour quota default, so a single overloaded response no longer pins every new session to the fallback for three days.
- `recoveryProbeMs` (default 5 minutes): once a transient entry is this old, the session retries the source model instead of preselecting the fallback, and a successful turn clears the entry. Set `0` to disable retrying. The default is shorter than the 10-minute transient cooldown on purpose: expired entries are pruned before they could be re-probed, so a longer probe window would never fire.
- `/model-fallback:clear [provider/model]`: drop one persistent entry, or all of them, without changing the active model.
- `state.json` entries record `transient` so the probe and the status line can tell capacity failures from quota failures.

### Fixed

- Do not clear a transient entry when the probed turn was interrupted (`stopReason: "aborted"`): an `Esc` proves nothing about the provider, so the cooldown keeps its remaining window instead of being deleted.
- Never re-probe early when the cooldown came from an explicit rule `cooldownMs` or from a `Retry-After`/`x-ratelimit-reset*` header. Those state how long the source must be avoided, so only the auto-classified transient default is retried before it expires.
- Treat Chinese allowance wording such as `用量已达上限` and `今日调用次数已用完` as quota exhaustion, while load wording such as `请求量超出限制` stays a transient throttling signal.
- Parse a bare leading status followed by provider prose (`429 该模型当前访问量过大`, `429 Usage limit reached for 5 hour`, `503 service unavailable`, `429 requests per minute exceeded`, `429 RATE_LIMIT_EXCEEDED`). Without a colon or JSON body these messages carried no recognizable status, so matching rules never fired. Unrelated leading counts such as `429 tokens remaining in context window` stay unmatched.
- `/model-fallback:status` now shows the remaining time and the transient flag per persistent entry.

## [0.6.0] - 2026-11-11

### Fixed

- Map status-free ChatGPT subscription usage-limit errors to `429`, so `Subscription Sharing usage limit`, the `subscription_sharing_..._usage_limit_exceeded` codes, and the SDK's ChatGPT usage-limit text trigger configured fallback rules after Pi's retries finish instead of failing the turn. Explicit HTTP statuses still take precedence.

## [0.5.11] - 2026-10-28

### Changed

- Move the Pi SDK development and test pins to the 1.4.0 wave. All four `@earendil-works` packages have to move together: the `app.*` keybinding ids that `getKeybindings().matches(data, "app.interrupt")` relies on reach `pi-tui`'s `Keybindings` interface through a `declare module` augmentation shipped in `pi-coding-agent`, so a single-package bump fails typecheck with `Argument of type '"app.interrupt"' is not assignable to parameter of type 'keyof Keybindings'`. No production code change was needed, and the smoke verification report is re-recorded against the 1.4.0 host.
- Bump `@types/node` from `26.6.4` to `26.6.5`.

## [0.5.10] - 2026-10-28

### Fixed

- Map bare `terminated` stream errors and `Request timed out.` errors with SDK diagnostic text to `503`, allowing configured fallback after Pi's retry budget is exhausted.

## [0.5.9] - 2026-10-26

### Fixed

- Map router-relayed stream death to `502` alongside the provider-level wording, so `upstream stream closed before a terminal event` (CLIProxyAPI and other routers) triggers fallback instead of failing the turn. The pattern accepts both `ended without` and `closed before` phrasings while still requiring the terminal-event object, so unrelated text such as `stream closed before headers` stays unmatched.
- Let explicit HTTP statuses win over the synthesized empty-response `502`. A relayed message carrying both, such as `429: stream closed before a terminal event`, now reports `429` as documented instead of `502`.

## [0.5.8] - 2026-10-22

### Changed

- Skip loading persistent fallback state at agent startup when fallback is disabled.

## [0.5.7] - 2026-10-19

### Fixed

- Remove the automatic `package.json` push release trigger restored in 0.5.6. Releases stay behind the explicit `release_authorized` dispatch so merged version bumps do not publish on merge, and publication is owned by the separate release lane.

## [0.5.6] - 2026-10-19

### Fixed

- Restore automatic releases on a `package.json` version bump pushed to `main`; the manual **Auto Release** dispatch stays available with `release_authorized` checked.

## [0.5.5] - 2026-10-19

### Fixed

- Serialize cooldown read-modify-write transactions across sessions and processes, publish state atomically, and coordinate reset and expiry pruning so cached snapshots cannot discard or resurrect other sessions' entries. Retry transient Windows sharing violations during atomic replacement.

### Changed

- Run CI on Windows as well as Ubuntu, and accept CRLF markdown when checking release docs.

## [0.5.4] - 2026-10-16

### Changed

- Pin Pi SDK development dependencies to 1.2.0 and verify the extension against the actual Pi host runtime.

## [0.5.3] - 2026-10-12

### Changed

- Require Pi 1.1 for the continuation boundary API and align Pi development dependencies with that release line.

### Fixed

- Continue failed requests after Pi's own retries without replaying the user prompt or dropping image inputs and completed tool results.
- Keep fallback-chain visitation across continuation loops, respect interruption and aborted settlement, and persist cooldowns only after successful target activation.
- Retain observed HTTP status and retry headers for the matching request when provider error text omits a status.
- Keep fallback active for the rest of the run after a config save mid-run; superseding pending fallback work no longer disables fallback until the next user prompt.
- Recognize Anthropic SDK status-plus-JSON and streaming errors so configured rate-limit and outage rules are evaluated. Treat interrupted Anthropic streams as `502` and supported connection failures as `503`, without changing rule defaults or matching cancellation.

## [0.5.2] - 2026-10-07

### Changed

- Update `@earendil-works/pi-*` development dependencies to `1.0.4`.

### Fixed

- Recognize a status in parentheses when a provider error wrapper precedes it, for example `omni API error (503): ...`. Previously such messages yielded no status, so rules listing `503` were never evaluated even when configured.

## [0.5.1] - 2026-09-30

### Changed

- Update `@earendil-works/pi-*` dependencies to `0.99.1`.

## [0.5.0] - 2026-09-22

### Added

- `reasons` rule option: match optional failure reason codes (for example `context_length_exceeded`) parsed from provider error messages, so status codes like `400` can trigger fallback only for specific causes such as context-length overflow. Reason-aware rules participate in shadowing analysis, and unrestricted earlier rules still shadow later reason-scoped rules.
- Never fall back to the failing model itself: rules whose fallback target equals the failing model are skipped so the next matching rule applies.
- Cascading fallback chains: when the active fallback model fails, other matching rules can move the session onward (for example `free → kimi-k2.6 → glm-5.3-flash`). Cascades never revisit a model already used in the current run, so circular rules cannot loop.

### Fixed

- Parse `Error: <status>` messages that carry no colon after the status, such as GitHub Copilot's `Error: 429 quota exceeded`. These fell between the leading-bare-status pattern, which requires a colon after the status, and the `error <status>` pattern, which requires whitespace directly after `error`, so Copilot quota exhaustion never triggered a fallback.
- Recognise a bare status followed by a quota noun, such as `429 quota exceeded`.

### Changed

- Bump Pi dev dependencies to `@earendil-works/*` 0.86.1 and `@types/node` 26.5.1.
- Refresh the fallback retry example in the README and usage docs.

## [0.4.0] - 2026-09-11

### Added

- `autoRetry` config option (default `true`): when a fallback switch happens after a failed turn, the failed user prompt is automatically re-queued so the turn retries on the fallback model.

### Fixed

- Parse leading bare status codes in provider error messages (for example `401: {...}` from OpenCode Go and OpenRouter) so fallback rules fire on real-world failure shapes.
- Auto-retry when a fallback model is merely preselected instead of skipping the switch path.
- Parse optional `Error:` prefixes before leading bare status codes.

### Changed

- Bump Pi dev dependencies to `@earendil-works/*` 0.84.4 and `@types/node` 26.4.0.
- Add `jiti` as a devDependency so auto-retry integration tests run in CI.

## [0.3.7] - 2026-08-22

### Changed

- Merge the 2026-08-22 managed OSS dependency and maintenance PR batch.
- Declare `@earendil-works/pi-agent-core` as a peerDependency to align with pi-extension-template.
- Add Buy Me a Coffee sponsor button to README and native GitHub funding link via `.github/FUNDING.yml`.

### Fixed

- Warn on completely shadowed fallback rules in config validation, save confirmations, status output, and config details without rejecting warning-bearing configs.
- Document the missing `git add`/`git commit` steps in `CONTRIBUTING.md` release instructions so maintainers can trigger auto-release after `npm version patch --no-git-tag-version`.
- Clarify that maintainers should update `CHANGELOG.md` before staging release files.

## [0.3.3] - 2026-07-04

### Changed

- Rewrite the README with real `pi-model-fallback` install, command, configuration, and state-path documentation instead of template placeholders.

## [0.3.2] - 2026-07-04

### Fixed

- Publish only from release refs, print Node/npm versions, and publish with `--provenance --access public` so npm Trusted Publishing uses the same known-good path as `pi-spotify-widget`.
- Release instructions now use `npm version patch --no-git-tag-version` so local tags do not race the auto-release workflow.

## 0.3.0

- Use `agent_start` for persistent preselect; `session_start` was not a Pi extension event.
- Persist fallback state from assistant error messages on `turn_end`, covering provider SDK errors that do not emit `after_provider_response`.

## 0.2.0

- Add persistent failover state. A matching provider failure now writes `model-fallback/state.json`, and future sessions preselect the fallback model before the first provider call until the cooldown expires.
- Parse retry/reset headers when available; otherwise default 429 cooldown to 72h and 5xx cooldown to 10m.
- `/model-fallback:reset` now clears persistent state.

All notable changes to this project will be documented in this file.

This project follows semantic versioning.

## [0.1.3] - 2026-06-19

### Changed

- CONTRIBUTING now reminds maintainers to run `npm pack --dry-run` after changing which `docs/` files ship in the package.

### Fixed

- README License section no longer ends with a literal `\n` placeholder.

## [0.1.2] - 2026-06-04

### Changed

- README and `docs/template-checklist.md` now follow the Pi OSS minimal-docs policy: `docs/` is optional, with explicit post-generation cleanup for template bootstrap docs.
- Template bootstrap docs (`github-template.md`, `repository-settings.md`, `typescript.md`) are labeled for delete-or-merge after setup.

## [0.1.1] - 2026-06-01

### Changed

- Publish workflow now supports npm publishing on merged package version bumps in addition to tags, releases, and manual dispatch.
- Publish workflow now installs a current npm CLI so npm Trusted Publishing OIDC is supported.
- CI and publish workflow commands no longer include literal trailing `\\n` text.

## [0.1.0] - 2026-06-30

### Added

- Initial Pi package template.
- Example extension, Agent Skill, prompt, and theme.
- CI and npm Trusted Publishing workflow.
