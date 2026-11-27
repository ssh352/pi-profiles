import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, parseArgs } from "@earendil-works/pi-coding-agent";

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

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
    }
    return profiles;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`Create ${file} to define your profiles.`);
    throw new Error(`Cannot load ${file}. ${error.message}`);
  }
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

export default async function (pi) {
  const cli = parseArgs(process.argv.slice(2));
  const hiddenProviders = new Set();
  let startupFailed = false;
  pi.registerFlag("profile", { type: "string", description: "Select a model, thinking, and provider preset" });

  function showProvider(provider) {
    if (hiddenProviders.has(provider)) {
      pi.unregisterProvider(provider);
      hiddenProviders.delete(provider);
    }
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
      ?? preset.thinking;

    // Pi has already selected and authenticated the model when --model is present.
    if (!cliModel && !await pi.setModel(model)) {
      throw new Error(`No credentials available for "${preset.model}".`);
    }
    if (thinking !== undefined) pi.setThinkingLevel(thinking);
  }

  pi.on("session_start", async (event, ctx) => {
    const name = pi.getFlag("profile");
    if (typeof name !== "string") return;

    try {
      const profiles = await readProfiles();
      const preset = getPreset(profiles, name);
      // Pi rebuilds the runtime on /new and drops the profile's model, so re-apply it.
      const reapply = event.reason === "startup" || event.reason === "new";
      if (reapply) await selectProfile(ctx, preset, name, reapply);
      // On resume and fork the session keeps its own model; keep both providers visible.
      scopeProviders(profiles, ctx.model?.provider, getPresetProvider(preset));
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

  pi.on("session_shutdown", (event) => {
    if (event.reason !== "reload") return;
    for (const provider of hiddenProviders) showProvider(provider);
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
        if (scoped) showProvider(getPresetProvider(preset));
        try {
          await selectProfile(ctx, preset, name);
        } finally {
          if (scoped) scopeProviders(profiles, ctx.model?.provider);
        }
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
      scopeProviders(profiles, getPresetProvider(preset));
    } catch (error) {
      // --list-models still prints the full catalog and exits; report the problem plainly.
      console.error(error.message);
    }
  }
}
