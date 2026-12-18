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

For detached reviewers, Pi Profiles exports `model:timestamp` in
`PI_PROFILE_ACTIVATION_<suffix>`. A provider header command derives the
suffix from the child's `PI_SUBAGENT_PARENT_SESSION`:

- For IDs containing only lowercase hex digits and hyphens (including
  generated UUIDs), replace each hyphen with an underscore.
- For every other ID, use an uppercase `X` followed by the lowercase hex
  encoding of the ID's UTF-8 bytes. For example, `a-b` maps to `a_b`,
  while `a_b` maps to `X615f62`.

Split the value at its final colon and forward the timestamp only when the
entire model name matches. A child inherits a snapshot at launch. Changing
the parent profile affects future launches only.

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

## Optional inline profile label

Add `"status": {}` to show the profile name beside the model in Pi's terminal
footer. It replaces Pi's optional provider prefix, so the name appears once
whether you launch with or without `--profile`. Omit `status` to keep Pi's
normal display. If your gateway reports the upstream in a response header,
map its values to short labels.

```json
{
  "remote": { "model": "cloud/example", "status": { "color": "warning" } },
  "auto": {
    "model": "gateway/example",
    "status": {
      "header": "X-Upstream",
      "values": {
        "cloud-provider": { "label": "cloud", "color": "warning" },
        "local-provider": { "label": "local", "color": "success" }
      }
    }
  }
}
```

`(auto→…)` appears on selection and at the start of each request. A successful
HTTP response with a mapped value changes it to `(auto→cloud)` or
`(auto→local)`. Unrecognized or missing values and failed attempts leave the
ellipsis in place. The last confirmed label stays visible until the next
request or selection. A background cache-warming request can also update
the label. This display has no effect on routing.

Header names are case-insensitive. Values match exactly and only configured
labels are displayed. Both the profile and each label accept an optional
Pi theme color (`accent`, `success`, `warning`, `error`, `muted` or `dim`).
Dynamic labels require a transport that exposes HTTP response headers to Pi.

When you switch models or resume without a launch profile, Pi Profiles can
infer the status from a provider that belongs to exactly one preset. If
several profiles share a provider, choose one explicitly to show its status.
Cycling models within that provider keeps the selected profile’s label.

Pi Profiles reuses Pi's built-in footer for the directory, Git branch,
usage, model and other extensions' statuses. It relies on the terminal UI
component layout and model line format tested with Pi 1.10.0. If the layout
is incompatible, Pi Profiles leaves the original footer in place and posts
a persistent warning in Pi's status area. The warning replaces the inline
feature until compatibility is restored. Use `/reload` after updating. A
different extension that owns the footer must display Pi's status area for
the warning to be visible.

## Development

`npm test` runs integration tests against the `pi` binary on `PATH` (override
with `PI_BIN`) using a local mock provider. Tests skip if Pi is unavailable.
The terminal tests also require `tmux` and run in isolated servers.
