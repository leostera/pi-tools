# Automodel

Use strong models without burning the weekly allowance unexpectedly. Select `pi-tools/automodel`; Pi records the physical model used for each answer while keeping Auto selected.

Requires Pi 1.5 or newer. This is the private workspace fork of [pi-model-fallback](https://github.com/eiei114/pi-model-fallback), not its npm package. See [UPSTREAM.md](../UPSTREAM.md) for provenance and [LICENSE](../LICENSE).

## Install the fork

From a checkout of `leostera/pi-tools`:

```sh
npm ci --ignore-scripts
pi remove npm:pi-model-fallback
pi install ./automodel
```

Run `/reload` in existing sessions. Do not load both forks: they register the same commands and configuration tool.

Use `model_fallback_config` to read, validate, and save `~/.pi/agent/model-fallback/config.json`. Existing upstream failure rules and cooldown state are preserved.

## Configure cloud routing

This example retains Opus → Grok → Astra on provider failures and guards Astra with Sol. All controller routes use high reasoning:

```json
{
  "version": 1,
  "enabled": true,
  "autoRetry": true,
  "thinkingLevel": "high",
  "auto": {
    "primary": { "provider": "anthropic", "model": "claude-opus-5-5" },
    "fallbacks": [
      { "provider": "xai", "model": "grok-4.7" },
      { "provider": "openai-codex", "model": "gpt-6.2-astra" },
      { "provider": "openai-codex", "model": "gpt-6.1-sol" }
    ]
  },
  "weeklyBudget": {
    "matchModels": [
      { "provider": "openai-codex", "model": "gpt-6.2-astra" }
    ],
    "fallback": { "provider": "openai-codex", "model": "gpt-6.1-sol" },
    "minRemainingPercent": 50,
    "pace": { "reservePercent": 10, "tolerancePercent": 5 }
  },
  "rules": [
    {
      "name": "opus-to-grok",
      "matchModels": [
        { "provider": "anthropic", "model": "claude-opus-5-5" }
      ],
      "statuses": [429, 500, 502, 503, 504, 529],
      "fallback": { "provider": "xai", "model": "grok-4.7" }
    },
    {
      "name": "grok-to-astra",
      "matchModels": [
        { "provider": "xai", "model": "grok-4.7" }
      ],
      "statuses": [429, 500, 502, 503, 504],
      "fallback": { "provider": "openai-codex", "model": "gpt-6.2-astra" }
    }
  ]
}
```

Select Auto with `/model`, searching for `pi-tools/automodel`. Its bottom-right footer always shows `(auto:<physical-provider>) <physical-model>`, including when only one provider is available. It updates at dispatch, not after the answer finishes. Before the first dispatch it shows the configured primary; resumed sessions show the most recent physical model. Narrow terminals prioritize the label over token statistics; extremely narrow labels are truncated to fit. Switching away from Auto restores Pi’s built-in footer.

With `auto.fallbacks` present, Auto tries the explicit primary-plus-fallback order until a model succeeds or every eligible target has failed. It skips missing models, providers without configured authentication, active cooldowns, and budget-blocked models. Every provider error can advance the chain, including authorization errors or opaque SDK failures; cancellation does not. Tool follow-ups and Pi’s own retries stay on the current route unless policy requires a downgrade. Each physical target is attempted at most once per run **after Pi’s own retries**; the final provider failure remains visible when exhausted. Duplicate targets are rejected. Auto never enumerates the whole model catalog. An empty `fallbacks` array means primary only (plus any explicitly configured budget downgrade). Without this field, existing status/reason-based error rules remain authoritative.

To prefer Astra immediately, set `auto.primary` to `openai-codex/gpt-6.2-astra` and `auto.fallbacks` to `[{"provider":"openai-codex","model":"gpt-6.1-sol"}]`; the physical-model rules still apply to their named models. Add an out-of-provider model to `auto.fallbacks` if it should be tried when Sol's shared allowance is exhausted. Physical selections can use a corresponding error rule.

### What protects the weekly budget?

- **Floor:** below 50% remaining, the example stops using Astra. Exactly 50% is still allowed unless pacing says otherwise.
- **Pace:** remaining quota must cover the fraction of the provider's actual seven-day window left, plus a reserve, minus a small tolerance. With a 10% reserve and 5-point tolerance, spending 30% in the first day is ahead of pace even though 70% remains.
- **Unknown usage:** unavailable, malformed, expired, or stale usage chooses the cheaper fallback, not optimistic Astra.
- **Reset:** fresh observations are required after the reset; the router never assumes usage returned to zero. Auto re-evaluates its primary on the next user request.
- **Continuations:** Auto checks every dispatch, including after tools. It otherwise keeps the physical model sticky to avoid unnecessary cache misses.
- **Physical selections:** guarded before each user run and when an error fallback would activate a guarded model. Use Auto for protection throughout long tool loops.

Pacing uses the average since the start of the weekly window, not a forecast of tomorrow's work. A fixed 50% floor stays in force near reset too; set `minRemainingPercent` to zero for pacing alone. Omit `pace` for a fixed floor alone.

The adapter reads the **default Codex weekly pool** using Pi's subscription credentials. It does not confuse a five-hour window, token-price estimate, API-key billing limit, or additional model-specific pool with that allowance. Fetches reject redirects and have a five-second deadline and 64 KiB response cap. Snapshots are cached for at most 60 seconds, never past reset; native HTTP headers and WebSocket rate-limit events can refresh them. Failed fetches retry after 30 seconds.

**Sol may share the same OpenAI allowance.** A cheaper model can slow spending but cannot guarantee the week will last. Multiple sessions can spend between observations; this is not a quota-reservation system.

### Inspect and control

- `/model-fallback:budget` refreshes allowance and explains the floor/pace decision on demand. Weekly allowance details are not pinned in the footer; budget routing still applies silently to Auto.
- `/model-fallback:status` shows configuration, reasoning, local delegation, and cooldowns.
- `/model-fallback:clear [provider/model]` clears error cooldowns without changing selection.
- `/model-fallback:reset` clears error cooldowns; Auto stays selected and re-evaluates its primary.
- `enabled: false` bypasses both error fallback and budget routing and disables local delegation.
- `autoRetry: false` records failure routing without automatically continuing a failed request.

## Optional local model: bounded tasks, not a weaker coding controller

A file read itself uses no model tokens. Interpretation of its contents does. `local_task` lets the controller delegate a bounded summary, extraction, or classification while keeping reasoning, debugging, tool use, and edits on a strong model.

First configure your vLLM or LM Studio endpoint in Pi's `models.json`, using its real served model ID. For example, this **template is not ready to paste unchanged**:

```json
{
  "providers": {
    "local-helper": {
      "baseUrl": "http://HOST:PORT/v1",
      "api": "openai-completions",
      "apiKey": "YOUR_LOCAL_SERVER_KEY",
      "models": [
        {
          "id": "SERVED_MODEL_ID",
          "reasoning": false,
          "contextWindow": 32768,
          "maxTokens": 4096
        }
      ]
    }
  }
}
```

Use the endpoint's actual context limits. No servers are launched or model weights downloaded by this extension. Pi supports `$ENV_VAR` keys; keep credentials out of repositories. A provider's name does not prove it runs locally: choosing the endpoint is a trust decision.

Then add this to the fallback config, substituting the configured provider/model:

```json
{
  "localModel": { "provider": "local-helper", "model": "SERVED_MODEL_ID" }
}
```

This makes `local_task` available on the next user run (subject to your tool allowlist). It receives only an instruction (up to 2,000 characters) and supplied text (up to 48,000 characters), no controller history, no tools, and no reasoning request. It has a 60-second deadline, a 2,048-token response budget, and returns at most 12,000 characters. Usage is included in Pi's nested-tool accounting.

There is no silent cloud fallback on failure. Attempted tool calls are rejected, and output is untrusted reference material: check consequential claims before acting. No automatic task classifier is enabled; deciding which tasks are safe to delegate needs evaluation against real examples first.
