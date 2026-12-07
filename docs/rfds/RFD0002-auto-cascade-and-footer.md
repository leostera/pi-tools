# RFD0002 - Exhaustive Auto cascade and physical-model footer

- Feature Name: `auto-cascade-and-footer`
- Status: Implemented (descriptive snapshot)
- Author: leostera
- Start Date: 2026-12-07

## Summary

Name the plugin `automodel` (`@leostera/automodel`, selectable as `pi-tools/automodel`). Retain the installed configuration/state paths and command/tool names so saved rules and cooldowns remain usable without duplicate model aliases. Add an explicit ordered `auto.fallbacks` list after `auto.primary`, and show `(auto:<provider>) <model>` on the bottom right while Auto is selected. The label names the dispatched physical model and is not replaced by the virtual provider name. This extends, rather than edits, RFD0001.

## Motivation and guide

A partially linked error-rule graph can stop before later usable models are tried. Auto should exhaust the explicitly configured order, not silently sweep a user's entire catalog or activate other paid providers. Users must also be able to see which provider and model are doing the current work, before that request completes.

Example: Opus → Grok → Astra → Sol. Missing authentication skips a target. A provider failure advances after Pi finishes its own retries. Weekly policy can skip Astra for Sol. When the last eligible target fails, its error remains visible; cancellation never starts another inference.

## Contract and boundaries

`auto.fallbacks` is an optional ordered array of distinct physical model references, excluding the primary. Presence enables exhaustive provider-error cascading, including opaque SDK errors and authorization errors. Absence retains the installed status/reason-based rule contract. An empty array is explicit primary-only routing; the independently configured budget fallback remains eligible. Physical model selections retain their existing rules.

The set of attempted physical models is per run. Queuing a fallback does not mark it as attempted: only dispatch does. Native retries and tool continuations can reuse their current model; a failed model is not revisited later in the cascade. Catalog/auth availability, error cooldowns, and budget decisions are resolved before dispatch. Exhaustion or cancellation surfaces normally, without replaying completed tools or adding another user request. Repeated candidates or policy cycles cannot ping-pong.

The custom footer uses Pi's public `setFooter` and context APIs, only in TUI mode and only for Auto. It keeps cwd, branch, session name, token/cache/cost totals, context percentage, reasoning, and extension statuses. The physical provider is always included, even when there is only one provider. The label has width priority over stats, uses Pi's ANSI/Unicode width utilities, and truncates only when it cannot physically fit. Before a first dispatch, it shows the configured primary; resume/tree navigation restores the last physical assistant model. Direct helper/compaction requests do not change the controller's label. Dispatch and git-branch changes request a render. Leaving Auto and session shutdown release the footer and its branch subscription.

## Alternatives and trade-offs

Following the old rule graph alone preserves status-specific routing but does not express a complete fallback order. Enumerating the catalog would silently change cost, privacy, and model-quality policy, so is rejected. Adding every possible provider to defaults is similarly rejected. Patching Pi's installed footer or reaching into private session objects would be fragile; the supported custom-footer API keeps ownership local to the extension, at the cost of explicitly rendering session stats instead of inheriting every private built-in display detail.

## Validation

Tests drive real Pi SDK cascades across four targets, exhaustion, missing models/auth, opaque and authorization errors, budget skips, and footer updates/restoration. Renderer tests check narrow and wide terminals, Unicode, sanitized labels, stats and nested usage accounting, branch refresh, cleanup, and non-TUI behavior. Existing continuation/cancellation tests remain mandatory regression coverage. No local model is enabled by this change.
