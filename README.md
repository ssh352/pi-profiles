# Pi Profiles

Select a configured Pi model and an optional thinking level by name. Requires Pi 1.6.0 or later.

```sh
pi install npm:@ssh352/pi-profiles
```

For development, use `pi install /absolute/path/to/ssh352-pi-profiles`.

Create `profile-presets.json` in your Pi agent directory (`~/.pi/agent` by
default, or the directory in `PI_CODING_AGENT_DIR`).

```json
{
  "gpt": { "model": "openai/gpt-6.2-sol" },
  "review": { "model": "openai/gpt-6.2-sol", "thinking": "high" },
  "local": { "model": "ollama/qwen2.5-coder:7b" }
}
```

Use model IDs from `pi --list-models`. Pi resolves models and credentials from
its usual configuration. Omitting `thinking` leaves Pi's configured level in
place, clamped to what the selected model supports.

Set `"activationTimestamp": true` on a profile for a local gateway that needs
the time of explicit selection. Launching with `--profile` or selecting it via
`/profile` records Unix seconds in the session and sends them in
`X-Profile-Activated-At` for that model. Selecting the same profile again
refreshes the time. Resuming without a launch profile restores the saved time.
Reloads, forks and `/new` do not grant a fresh activation. The timestamp is
client metadata and carries no authentication.

An optional `models` array narrows the profile's provider to the listed model
IDs. Each entry has an `id` — the model ID without the provider prefix, which
for a nested provider such as `openrouter/anthropic/claude-sonnet-4` keeps the
remaining slashes — plus `thinkingLevels` and `defaultThinking`. The list must
include the profile's startup model. Pi offers only the levels supported by both
the list and the provider. `ultra` can be saved in `thinkingLevels` for catalogs
that publish it, but Pi 1.6 cannot select it. A profile's `thinking` overrides
`defaultThinking` for its startup model, and must be one of that model's
`thinkingLevels`. A provider's image and classifier models stay available.

```sh
pi --profile gpt
pi --profile review -p 'Review this change'
pi --profile review --thinking low
pi --profile local --list-models
```

When you launch with `--profile`, Pi hides models from providers assigned to
other profiles. This applies to built-in providers and providers defined in
`models.json`. Profiles can share a provider, as `gpt` and `review` do above.
Profiles must not name a provider supplied by another extension: hiding
replaces that provider's model list, and switching profiles restores Pi's own
catalog, not the extension's, so the provider stays missing until `/reload`.

In a running session, use `/profile` to pick a preset or `/profile review`
to select one by name and update the provider scope of a profiled session.
The launch profile stays authoritative: `/new` re-applies it, so a preset you
picked with `/profile` does not survive `/new`. In a running session, `/resume`
and `/fork` keep that session's own model and leave both its provider and the
profile's provider visible; starting Pi with `-c` or `--resume` re-applies the
launch profile instead.

`--model` must resolve to the profile's model at launch. Launching Pi without a
profile uses its usual defaults.

## Development

`npm test` runs integration tests against the `pi` binary on `PATH` (override
with `PI_BIN`), using a local mock provider; they are skipped when no binary is
found.
