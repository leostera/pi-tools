# RFD0001 - Budget-aware model routing

- Feature Name: `budget-aware-model-routing`
- Status: Implemented (initial slice; descriptive snapshot)
- Author: leostera
- Start Date: 2026-12-07

## Summary

Fork pi-model-fallback into this workspace and add a native `pi-tools/auto` virtual model. Keep error failover, weekly-budget policy, and bounded local delegation separate. Auto retains the selected virtual model while recording each physical dispatch. Local models assist a strong controller; they do not silently inherit its entire coding session.

## Motivation

Astra can spend a shared weekly OpenAI allowance before its reset. Waiting for a 429 is too late. A remaining-percentage floor helps, but cannot tell whether spending is ahead of the weekly pace. Cheap, bounded interpretation work can also run on an explicitly configured local OpenAI-compatible provider without giving it editing or shell tools.

## Goals and non-goals

Protect a configurable weekly reserve, use provider reset timestamps rather than calendar weeks, preserve the existing failure chain and reasoning settings, and make every route visible. Automatic complexity classification and autonomous local editing are out of scope for the first slice. No hardware, model size, host address, or credentials are assumed.

## Guide-level explanation

Select `pi-tools/auto`. Its configured primary follows the existing error rules (for example Opus → Grok → Astra). Before dispatching a budget-guarded model, check the OpenAI weekly allowance. Route to Sol when the remaining allowance is below a configured floor or below a reset-aware spending envelope. Unknown usage also routes to Sol, with a visible reason. Sol may consume the same allowance: this is spending reduction, not a guarantee against exhaustion.

When `localModel` is configured, `local_task` accepts an explicit instruction and bounded text, sends only those to that physical model with no tools and reasoning off, and returns its answer to the controller. Ordinary file reads still run locally through Pi's tools. Delegation costs an extra inference and is useful only when its returned summary/extraction saves more than it costs. Output is untrusted reference material, not authorization to act.

## Reference-level explanation

### Configuration and policy

Extend the upstream version-1 configuration with optional `thinkingLevel`, `auto.primary`, `weeklyBudget`, and `localModel`. Existing error rules, state, commands, and confirmation tool remain valid. The weekly policy names exact source models and a different fallback, a `minRemainingPercent` floor, and optional pace parameters `reservePercent` and `tolerancePercent`.

For a verified seven-day window, let `t` be the fraction of its duration left until reset. Required remaining percent is `max(floor, reserve + (100 - reserve) * t - tolerance)`. Route away below that envelope. This is an average-since-window-start pacing rule, not a prediction of future workloads. A fixed floor remains in force even near reset; users can set it to zero for pacing alone.

### Usage boundary

Read only the authenticated OpenAI Codex usage endpoint, rejecting redirects. Resolve credentials through Pi, never by copying or printing credential files. Parse a weekly window by its duration, not by assuming secondary always means weekly. Ignore expired or malformed data; never assume a reset means zero usage. Cache fresh snapshots for at most 60 seconds and never past their reset. Provider headers and `codex.rate_limits` events can refresh observations. Fetch failures are not healthy quota. Do not persist credentials or raw usage responses.

### Lifecycle and failures

For a physical source model, guard before a user run. Auto checks before every dispatch, including continuations. Budget changes happen between requests, never mid-stream. Auto preserves a physical route during tool follow-ups and retries unless budget policy requires a downgrade; it uses the existing final actionable boundary for error failover and continuation, preserving tool results and excluding only failed assistant entries. Failure chains cannot revisit a model within a run. Request cancellation prevents another inference.

At the next user run Auto re-evaluates its primary and active cooldowns. Weekly data is refreshed after expiry/reset, so a prior downgrade does not stick forever. Explicit physical model selections remain supported, but Auto is the per-request protection path.

### Local delegation boundary

The local model must be an existing physical model configured through Pi (LM Studio or vLLM are ordinary OpenAI-compatible endpoints). No URLs are inferred and no servers are launched. Delegation receives only explicitly supplied text, has no filesystem/shell/editing tools, a bounded output budget and deadline, and propagates cancellation and usage accounting. Failure is visible to the controller; there is no silent cloud fallback. The configured endpoint is a trust decision, not proof that a provider ID containing 'local' is on-device.

### Invariants and validation

Executable tests cover parsing, exact floor/pace boundaries, non-weekly windows, stale and reset data, unavailable usage, cache expiry, auth/error redaction, real SDK dispatch, failure continuation without tool replay, physical guard behavior, and bounded tool-free local calls. The existing fork tests remain as regression coverage. Expose route reasons and usage age without prompts or secrets.

## Drawbacks

Usage can lag and concurrent sessions can spend between observations. A 60-second cache is bounded staleness, not a reservation. Switching physical models can lose prompt caches. A fixed 50% floor can leave unused quota late in the week. Local output can be wrong; the controller remains responsible for checking consequential claims.

## Rationale and alternatives

A native virtual model keeps selection separate from dispatch and compacts for the physical model's context limit. Repeatedly changing the selected model obscures intent. A heuristic that calls every file read cheap confuses tool execution with interpretation. Sending the full transcript to a local classifier/model on every request adds latency, exposure, and cache churn; start with explicit delegation instead. Error-only fallback cannot protect a reserve.

## Prior art

- [pi-model-fallback](https://github.com/eiei114/pi-model-fallback): preserve its continuation boundary, cooldown locking, and attribution.
- Pi's native virtual models and Jev routing example: separate selected and dispatched models and persist route state on the session branch.
- [Codex rate-limit parser](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/rate_limits.rs) and backend rate-limit window schema: use reported durations and reset times, not estimated token prices.

## Unresolved questions

Which local endpoint/model should be configured first? Automatic local routing requires a representative correctness corpus and an explicit acceptable error rate before enabling it by default. Different providers' budgets and additional per-model OpenAI limit pools are future work; the first budget adapter protects the default Codex pool only.
