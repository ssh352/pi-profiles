# Changelog

## 0.5.0

- Detached reviewers can forward the original profile activation timestamp for a matching parent session and model, including sessions created with `--session-id`.

## 0.4.0

- Set `status` on a profile to show its name once beside the model in Pi's terminal footer, with an optional theme color.
- Map response header values to colored upstream labels. Each request starts with a dim ellipsis until a successful response identifies a configured upstream.
- Status follows profile and model changes. Resuming a session can recover the indicator from an unambiguous provider without renewing its activation.
- Incompatible footer layouts trigger a persistent warning. Other extensions' status messages keep their usual place.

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
