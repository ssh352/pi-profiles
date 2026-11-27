# Changelog

## 0.2.0

- `--profile` selects a model, thinking level, and provider scope from `profile-presets.json` in the Pi agent directory.
- `/profile` switches preset mid-session and re-scopes providers.
- `--list-models` honours the launch profile.
- `/new` re-applies the launch profile; resumed and forked sessions keep their own model visible alongside the profile's provider.
