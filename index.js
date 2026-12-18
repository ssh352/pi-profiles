import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime, parseArgs } from "@earendil-works/pi-coding-agent";
import { installProfileFooter } from "./footer.js";

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const catalogThinkingLevels = [...thinkingLevels, "ultra"];
const statusColors = ["accent", "success", "warning", "error", "muted", "dim"];

function validLabel(text) {
  return typeof text === "string" && text.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(text);
}

function validStatus(status) {
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const validColor = color => color === undefined || statusColors.includes(color);
  if (!object(status) || !validColor(status.color)) return false;
  if (status.header === undefined && status.values === undefined) return true;
  return typeof status.header === "string" && /^[a-z0-9-]+$/i.test(status.header) &&
    object(status.values) && Object.keys(status.values).length > 0 &&
    Object.values(status.values).every(value => object(value) && validColor(value.color) && validLabel(value.label));
}

async function readProfiles() {
  const file = join(getAgentDir(), "profile-presets.json");
  try {
    const profiles = JSON.parse(await readFile(file, "utf8"));
    if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) {
      throw new Error("Expected an object keyed by profile name.");
    }

    for (const [name, preset] of Object.entries(profiles)) {
      if (!preset || typeof preset.model !== "string" || !/^[^/\s]+\/\S+$/.test(preset.model)) {
        throw new Error(`Profile "${name}" needs a provider/model value.`);
      }
      if (preset.thinking !== undefined && !thinkingLevels.includes(preset.thinking)) {
        throw new Error(`Invalid thinking level for "${name}". Use ${thinkingLevels.join(", ")}.`);
      }
      if (preset.activationTimestamp !== undefined && typeof preset.activationTimestamp !== "boolean") {
        throw new Error(`Profile "${name}" needs a boolean activationTimestamp.`);
      }
      if (preset.status !== undefined && (!validLabel(name) || !validStatus(preset.status))) {
        throw new Error(`Invalid status for "${name}". Check the color, response header and labeled values.`);
      }
      if (preset.models !== undefined) {
        if (!Array.isArray(preset.models)) {
          throw new Error(`Invalid model list or thinking levels for "${name}".`);
        }
        if (!preset.models.every((entry) =>
          entry && isModelId(entry.id) &&
          Array.isArray(entry.thinkingLevels) &&
          entry.thinkingLevels.every((level) => catalogThinkingLevels.includes(level)) &&
          entry.thinkingLevels.some((level) => thinkingLevels.includes(level)) &&
          thinkingLevels.includes(entry.defaultThinking) && entry.thinkingLevels.includes(entry.defaultThinking)
        )) {
          throw new Error(`Invalid model list or thinking levels for "${name}".`);
        }
        const ids = new Set(preset.models.map(({ id }) => id));
        const startup = preset.model.slice(preset.model.indexOf("/") + 1);
        if (ids.size !== preset.models.length || !ids.has(startup)) {
          throw new Error(`The model list for "${name}" must include its default model and contain unique IDs.`);
        }
        // Pi masks levels absent from this list, so the profile's own level must be offered.
        const startupEntry = preset.models.find(({ id }) => id === startup);
        if (preset.thinking !== undefined && !startupEntry.thinkingLevels.includes(preset.thinking)) {
          throw new Error(`Thinking level "${preset.thinking}" for "${name}" is not offered by "${startup}".`);
        }
      }
    }
    return profiles;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`Create ${file} to define your profiles.`);
    throw new Error(`Cannot load ${file}. ${error.message}`);
  }
}

function isModelId(id) {
  return typeof id === "string" && id.length > 0 && !/\s/.test(id) && !id.startsWith("/") && !id.endsWith("/");
}

function getPreset(profiles, name) {
  if (!Object.hasOwn(profiles, name)) {
    throw new Error(`Unknown profile "${name}". Available profiles: ${Object.keys(profiles).join(", ") || "(none)"}.`);
  }
  return profiles[name];
}

function getPresetProvider(preset) {
  return preset.model.split("/", 1)[0];
}

function getPresetThinking(preset, model) {
  if (preset.model === `${model.provider}/${model.id}` && preset.thinking !== undefined) return preset.thinking;
  return preset.models?.find(({ id }) => id === model.id)?.defaultThinking;
}

export default async function (pi) {
  const cli = parseArgs(process.argv.slice(2));
  const hiddenProviders = new Set();
  let filteredProvider;
  let activePreset;
  let startupFailed = false;
  let activation;
  const entryType = "pi-profiles.activation";

  // Status follows the current provider even in unscoped sessions. A provider
  // shared by multiple profiles needs an explicit selection to disambiguate it.
  let statusProfiles = {};
  let status;
  let route;
  let footer;
  let awaitingResponse = false;

  function profileLabel(theme) {
    const tint = (text, color) => color ? theme.fg(color, text) : text;
    const name = tint(status.name, status.color);
    if (!status.header) return name;
    return name + "→" + (route ? tint(route.label, route.color) : tint("…", "dim"));
  }

  function selectStatus(ctx, model, preferred = status?.name) {
    if (ctx.mode !== "tui") return;
    const candidates = Object.entries(statusProfiles).filter(([, p]) => getPresetProvider(p) === model?.provider);
    const [name, preset] = candidates.find(([key]) => key === preferred) ??
      (candidates.length === 1 ? candidates[0] : []);
    awaitingResponse = false;
    route = undefined;
    if (preset?.status) {
      status = { ...preset.status, name };
      footer ??= installProfileFooter(ctx, profileLabel);
      footer.refresh();
    } else if (status) {
      footer.close();
      footer = undefined;
      status = undefined;
    }
  }

  // Detached Pi reviewers inherit the environment and their parent session ID.
  // Export the original selection time, never the child launch time.
  let activationKey;
  function setActivation(value) {
    if (activationKey) delete process.env[activationKey];
    activationKey = undefined;
    activation = value;
    if (value) {
      // Keep generated UUID keys compatible. X is outside the legacy hex alphabet.
      const id = value.sessionId;
      const suffix = /^[a-f0-9-]+$/.test(id) ? id.replaceAll("-", "_") : "X" + Buffer.from(id, "utf8").toString("hex");
      activationKey = "PI_PROFILE_ACTIVATION_" + suffix;
      process.env[activationKey] = value.model + ":" + value.at;
    }
  }

  // Only an explicit selection starts a new interval. Forks copy branch entries
  // but have a different session ID. A plain resume can restore the original time.
  function recordSelection(ctx, preset) {
    if (!activation && !preset.activationTimestamp) return;
    setActivation(preset.activationTimestamp
      ? { sessionId: ctx.sessionManager.getSessionId(), model: preset.model, at: Math.floor(Date.now() / 1000) }
      : undefined);
    pi.appendEntry(entryType, activation ?? null);
  }

  pi.on("before_provider_headers", ({ headers }, ctx) => {
    if (activation && activation.model === `${ctx.model?.provider}/${ctx.model?.id}` &&
      activation.sessionId === ctx.sessionManager.getSessionId()) {
      headers["x-profile-activated-at"] = String(activation.at);
    }
    if (status?.header) {
      awaitingResponse = true;
      route = undefined;
      footer.refresh();
    }
  });

  pi.on("after_provider_response", response => {
    // A failed attempt may be retried. Only show configured labels for a 2xx.
    if (!awaitingResponse || response.status < 200 || response.status >= 300) return;
    awaitingResponse = false;
    const value = response.headers[status.header.toLowerCase()];
    route = value && Object.hasOwn(status.values, value) ? status.values[value] : undefined;
    footer.refresh();
  });

  pi.registerFlag("profile", { type: "string", description: "Select a model, thinking, and provider preset" });

  function showProvider(provider) {
    if (hiddenProviders.has(provider) || filteredProvider === provider) {
      pi.unregisterProvider(provider);
      hiddenProviders.delete(provider);
      if (filteredProvider === provider) filteredProvider = undefined;
    }
  }

  function scopeProfile(profiles, preset, registry, currentModel) {
    const provider = getPresetProvider(preset);
    if (filteredProvider !== undefined) showProvider(filteredProvider);
    showProvider(provider);
    if (preset.models) {
      const models = [];
      const seen = new Set();
      for (const entry of preset.models) {
        const model = registry.find(provider, entry.id);
        if (!model || seen.has(model.id)) continue;
        const thinkingLevelMap = { ...model.thinkingLevelMap };
        for (const level of catalogThinkingLevels) {
          if (!entry.thinkingLevels.includes(level)) thinkingLevelMap[level] = null;
        }
        models.push({ ...model, thinkingLevelMap });
        seen.add(model.id);
      }
      if (currentModel?.provider === provider && !seen.has(currentModel.id)) {
        models.push(currentModel);
        seen.add(currentModel.id);
      }
      // The registered list replaces the provider's catalog, so keep its non-chat models.
      for (const model of [...registry.getModelsOfType("image", provider), ...registry.getModelsOfType("classifier", provider)]) {
        if (seen.has(model.id)) continue;
        models.push(model);
        seen.add(model.id);
      }
      // Without the startup model the profile cannot be applied; leave the catalog alone and
      // let selectProfile report it, instead of registering an empty provider.
      if (models.some(({ id }) => id === preset.model.slice(preset.model.indexOf("/") + 1))) {
        pi.registerProvider(provider, { models });
        filteredProvider = provider;
      }
    }
    scopeProviders(profiles, provider, currentModel?.provider);
  }

  function scopeProviders(profiles, ...activeProviders) {
    const providers = new Set(Object.values(profiles).map(getPresetProvider));
    for (const provider of activeProviders) if (provider) providers.delete(provider);
    for (const provider of hiddenProviders) {
      if (!providers.has(provider)) showProvider(provider);
    }
    for (const provider of providers) {
      if (hiddenProviders.has(provider)) continue;
      // A runtime-only model override applies to the picker, cycling and --list-models.
      pi.registerProvider(provider, { models: [] });
      hiddenProviders.add(provider);
    }
  }

  async function selectProfile(ctx, preset, name, startup = false) {
    const slash = preset.model.indexOf("/");
    const model = ctx.modelRegistry.find(preset.model.slice(0, slash), preset.model.slice(slash + 1));
    if (!model) throw new Error(`Model "${preset.model}" for profile "${name}" is unavailable.`);

    const cliModel = startup ? cli.model : undefined;
    if (cliModel && (ctx.model?.id !== model.id || ctx.model?.provider !== model.provider)) {
      throw new Error(`--model conflicts with --profile ${name}, which selects ${preset.model}.`);
    }

    const thinking = (startup ? cli.thinking : undefined)
      ?? cliModel?.match(/:(off|minimal|low|medium|high|xhigh|max)$/)?.[1]
      ?? getPresetThinking(preset, model);

    // A scoped model carries the profile's updated thinking levels.
    if ((!cliModel || preset.models) && !await pi.setModel(model)) {
      throw new Error(`No credentials available for "${preset.model}".`);
    }
    if (thinking !== undefined) pi.setThinkingLevel(thinking);
  }

  function restoreActivation(ctx) {
    const saved = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === entryType)?.data;
    setActivation(saved?.sessionId === ctx.sessionManager.getSessionId() && Number.isSafeInteger(saved?.at)
      ? saved : undefined);
  }

  pi.on("session_tree", (_, ctx) => {
    restoreActivation(ctx);
    selectStatus(ctx, ctx.model);
  });

  pi.on("session_start", async (event, ctx) => {
    restoreActivation(ctx);
    const name = pi.getFlag("profile");
    if (typeof name !== "string") {
      // Plain Pi sessions still work without a presets file.
      if (ctx.mode === "tui") {
        statusProfiles = await readProfiles().catch(() => ({}));
        selectStatus(ctx, ctx.model);
      }
      return;
    }

    try {
      const profiles = await readProfiles();
      const preset = getPreset(profiles, name);
      // Pi rebuilds the runtime on /new and drops the profile's model, so re-apply it.
      const reapply = event.reason === "startup" || event.reason === "new";
      scopeProfile(profiles, preset, ctx.modelRegistry, reapply ? undefined : ctx.model);
      // setModel fires model_select; keep the handler from applying a stale preset.
      activePreset = undefined;
      if (reapply) await selectProfile(ctx, preset, name, reapply);
      if (event.reason === "startup") recordSelection(ctx, preset);
      activePreset = preset;
      statusProfiles = profiles;
      selectStatus(ctx, ctx.model, name);
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(error.message, "error");
      } else {
        console.error(error.message);
      }
      if (event.reason === "startup") {
        startupFailed = true;
        process.exitCode = 1;
        ctx.shutdown();
      }
    }
  });

  pi.on("session_shutdown", (event, ctx) => {
    setActivation(undefined);
    selectStatus(ctx, undefined);
    if (event.reason !== "reload") return;
    for (const provider of hiddenProviders) showProvider(provider);
    if (filteredProvider !== undefined) showProvider(filteredProvider);
  });

  pi.on("model_select", ({ model }, ctx) => {
    selectStatus(ctx, model);
    if (!activePreset?.models || model.provider !== getPresetProvider(activePreset)) return;
    const thinking = getPresetThinking(activePreset, model);
    if (thinking !== undefined) pi.setThinkingLevel(thinking);
  });

  // Print mode still processes queued prompts after ctx.shutdown().
  pi.on("input", () => startupFailed ? { action: "handled" } : undefined);

  pi.registerCommand("profile", {
    description: "Choose a model and thinking preset",
    async handler(args, ctx) {
      await ctx.waitForIdle();
      try {
        const profiles = await readProfiles();
        const names = Object.keys(profiles);
        if (!names.length) throw new Error("No profiles are configured.");
        const name = args.trim() || await ctx.ui.select("Choose a profile", names);
        if (!name) return;
        const preset = getPreset(profiles, name);
        const scoped = typeof pi.getFlag("profile") === "string";
        const previousPreset = activePreset;
        try {
          if (scoped) scopeProfile(profiles, preset, ctx.modelRegistry);
          activePreset = undefined;
          await selectProfile(ctx, preset, name);
        } catch (error) {
          activePreset = previousPreset;
          if (scoped) {
            if (previousPreset) scopeProfile(profiles, previousPreset, ctx.modelRegistry, ctx.model);
            else scopeProviders(profiles, ctx.model?.provider);
          }
          throw error;
        }
        recordSelection(ctx, preset);
        if (scoped) activePreset = preset;
        statusProfiles = profiles;
        selectStatus(ctx, ctx.model, name);
        ctx.ui.notify(`${name} · ${preset.model} · ${pi.getThinkingLevel()}`, "info");
      } catch (error) {
        ctx.ui.notify(error.message, "error");
      }
    },
  });

  // Pi prints the CLI catalog before dispatching session_start.
  const listedProfile = cli.unknownFlags?.get("profile");
  if (cli.listModels !== undefined && !cli.help && typeof listedProfile === "string") {
    try {
      const profiles = await readProfiles();
      const preset = getPreset(profiles, listedProfile);
      if (preset.models) {
        const registry = new ModelRegistry(await ModelRuntime.create());
        scopeProfile(profiles, preset, registry);
      } else {
        scopeProviders(profiles, getPresetProvider(preset));
      }
    } catch (error) {
      // --list-models still prints the full catalog and exits; report the problem plainly.
      console.error(error.message);
    }
  }
}
