# Automodel

The workspace package is now `@leostera/automodel` in `automodel/`, and the selectable virtual model is **`pi-tools/automodel`**. The footer still uses the compact `(auto:<provider>) <model>` format.

Use `pi install ./automodel` from the pi-tools repository root. Remove the old local `pi-model-fallback` package declaration so both entries do not load. Set `defaultProvider` to `pi-tools` and `defaultModel` to `automodel` for new sessions. After `/reload`, choose `pi-tools/automodel` through `/model` in any existing session that selected the old virtual ID. The old virtual model is not registered as a second alias.

Existing `model-fallback/config.json`, `model-fallback/state.json`, `model_fallback_config`, and `/model-fallback:*` commands are retained as the configuration/state contract, so saved rules and cooldowns do not need a lossy migration. The `auto` configuration key remains unchanged. See [the routing guide](docs/routing.md) for the ordered cascade and weekly policy. No local model is enabled by this rename.
