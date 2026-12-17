# Changelog

## 0.3.0

- Set `activationTimestamp` to `true` to send the profile's selection time in `X-Profile-Activated-At` for its model. The timestamp follows the active session branch across `/tree` navigation and reloads.
- A profile can list `models` to narrow its provider to those models, each with its own `thinkingLevels` and `defaultThinking`; Pi then offers only the levels an entry lists and applies the entry's default when the model changes.
- Configuration mistakes fail loudly instead of being silently clamped or ignored: duplicate list ids, a startup model missing from the list, and a profile `thinking` level the startup entry does not offer are all rejected.
- `/new` re-applies the narrowed scope, `/profile` rolls back a switch whose model is unavailable, and re-scoping the same provider is idempotent.

## 0.2.0

- `--profile` selects a model, thinking level, and provider scope from `profile-presets.json` in the Pi agent directory.
- `/profile` switches preset mid-session and re-scopes providers.
- `--list-models` honours the launch profile.
- `/new` re-applies the launch profile; resumed and forked sessions keep their own model visible alongside the profile's provider.
