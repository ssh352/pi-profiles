// Integration tests: run this extension through a real Pi binary against a
// local OpenAI-compatible mock. Skipped when no `pi` binary is available.
//
//   node --test test/            # uses `pi` on PATH
//   PI_BIN=/path/to/pi node --test test/
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
const piBin = process.env.PI_BIN ?? "pi";
const version = spawnSync(piBin, ["--version"], { encoding: "utf8" });
// An explicitly configured binary that does not run is a broken setup, not a skip.
if (process.env.PI_BIN && version.status !== 0) {
  throw new Error(`PI_BIN does not run: ${piBin}. ${version.error?.message ?? version.stderr ?? ""}`);
}
const available = version.status === 0;
const skip = available ? undefined : `no pi binary (${piBin}); set PI_BIN`;

let server;
let baseUrl;
const requests = [];

before(async () => {
  if (!available) return;
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      let model = "unknown";
      try {
        model = JSON.parse(body).model ?? model;
      } catch {}
      requests.push({ url: request.url, model, activated: request.headers["x-profile-activated-at"] });
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 0,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(chunk({ role: "assistant", content: `MOCK-OK ${model}` }, null));
      response.write(chunk({}, "stop"));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

// Two providers and two profiles: `a` shares nothing with `b`.
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pi-profiles-test-"));
  const provider = (ids) => ({ baseUrl, api: "openai-completions", apiKey: "test", models: ids.map((id) => ({ id, reasoning: true })) });
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({ providers: { pa: provider(["pa-one", "pa-two"]), pb: provider(["pb-one"]) } }),
  );
  await writeFile(
    join(dir, "profile-presets.json"),
    JSON.stringify({ a: { model: "pa/pa-one" }, b: { model: "pb/pb-one", thinking: "high" } }),
  );
  return dir;
}

function run(agentDir, args) {
  return new Promise((resolve) => {
    const child = spawn(piBin, ["-e", extensionDir, ...args], {
      cwd: agentDir,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// Minimal RPC client: JSONL commands out, correlated responses in.
function startRpc(agentDir, args) {
  const child = spawn(piBin, ["-e", extensionDir, "--mode", "rpc", ...args], {
    cwd: agentDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const events = [];
  const waiters = [];
  let buffer = "";
  let nextId = 0;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (data) => {
    buffer += data;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "response" && record.id && pending.has(record.id)) {
        const { resolve, reject } = pending.get(record.id);
        pending.delete(record.id);
        if (record.success) resolve(record.data);
        else reject(new Error(record.error));
      } else {
        events.push(record);
        for (const waiter of [...waiters]) waiter(record);
      }
    }
  });

  const request = (type, params = {}) =>
    new Promise((resolve, reject) => {
      const id = `t${++nextId}`;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`timeout: ${type}`));
      }, 30_000);
      pending.set(id, {
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(`${JSON.stringify({ id, type, ...params })}\n`);
    });

  const mark = () => events.length;
  const waitFor = (predicate, from = 0, timeout = 30_000) =>
    new Promise((resolve, reject) => {
      const seen = events.slice(from).find(predicate);
      if (seen) return resolve(seen);
      const waiter = (record) => {
        if (!predicate(record)) return;
        clearTimeout(timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        resolve(record);
      };
      const timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(new Error("timeout waiting for event"));
      }, timeout);
      waiters.push(waiter);
    });

  return { request, mark, waitFor, stop: () => child.kill() };
}

async function availableModels(rpc) {
  const data = await rpc.request("get_available_models");
  return (data.models ?? []).map((model) => `${model.provider}/${model.id}`).sort();
}

// Pi applies session_start handlers asynchronously, so poll briefly after a switch.
async function until(check, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function findSessionFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await findSessionFiles(path)));
    else if (entry.name.endsWith(".jsonl")) found.push(path);
  }
  return found.sort();
}

test("applies the profile's model in print mode", { skip }, async () => {
  const dir = await fixture();
  try {
    const { code, stdout, stderr } = await run(dir, ["--profile", "a", "-p", "hi"]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /MOCK-OK pa-one/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accepts --model when it matches the profile", { skip }, async () => {
  const dir = await fixture();
  try {
    const { code, stdout, stderr } = await run(dir, ["--profile", "b", "--model", "pb/pb-one", "-p", "hi"]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /MOCK-OK pb-one/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a conflicting --model", { skip }, async () => {
  const dir = await fixture();
  try {
    const { code, stderr } = await run(dir, ["--profile", "b", "--model", "pa/pa-one", "-p", "hi"]);
    assert.equal(code, 1);
    assert.match(stderr, /--model conflicts with --profile b, which selects pb\/pb-one/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports an unknown profile", { skip }, async () => {
  const dir = await fixture();
  try {
    const { code, stderr } = await run(dir, ["--profile", "zzz", "-p", "hi"]);
    assert.equal(code, 1);
    assert.match(stderr, /Unknown profile "zzz"\. Available profiles: a, b\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scopes --list-models to the profile's provider", { skip }, async () => {
  const dir = await fixture();
  try {
    const { code, stdout, stderr } = await run(dir, ["--profile", "a", "--list-models"]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /pa-one/);
    assert.match(stdout, /pa-two/);
    assert.doesNotMatch(stdout, /pb-one/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/new re-applies the launch profile", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  const rpc = startRpc(dir, ["--profile", "b"]);
  try {
    assert.equal((await rpc.request("get_state")).model.id, "pb-one");

    let from = rpc.mark();
    await rpc.request("prompt", { message: "hi" });
    await rpc.waitFor((record) => record.type === "agent_settled", from);

    await rpc.request("new_session");

    const state = await rpc.request("get_state");
    assert.equal(state.model.id, "pb-one");
    assert.equal(state.thinkingLevel, "high");

    from = rpc.mark();
    await rpc.request("prompt", { message: "hi" });
    await rpc.waitFor((record) => record.type === "agent_settled", from);
    assert.equal(requests.at(-1).model, "pb-one");

    // Re-applying must stay idempotent across repeated /new.
    await rpc.request("new_session");
    assert.equal((await rpc.request("get_state")).model.id, "pb-one");
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
test("--model stays applied across /new", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  const rpc = startRpc(dir, ["--profile", "b", "--model", "pb/pb-one"]);
  try {
    assert.equal((await rpc.request("get_state")).model.id, "pb-one");
    await rpc.request("new_session");
    const state = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pb-one" ? current : undefined;
    });
    assert.equal(state?.model.id, "pb-one");
    assert.deepEqual(await availableModels(rpc), ["pb/pb-one"]);
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--thinking stays applied across /new", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  const rpc = startRpc(dir, ["--profile", "b", "--thinking", "low"]);
  try {
    assert.equal((await rpc.request("get_state")).thinkingLevel, "low");
    await rpc.request("new_session");
    const level = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pb-one" && current.thinkingLevel === "low" ? "low" : undefined;
    });
    assert.equal(level, "low");
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an in-session /profile does not survive /new", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  const rpc = startRpc(dir, ["--profile", "b"]);
  try {
    await rpc.request("prompt", { message: "/profile a" });
    const switched = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pa-one" ? current : undefined;
    });
    assert.equal(switched?.model.id, "pa-one");
    assert.deepEqual(await availableModels(rpc), ["pa/pa-one", "pa/pa-two"]);

    await rpc.request("new_session");
    const reverted = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pb-one" ? current : undefined;
    });
    assert.equal(reverted?.model.id, "pb-one");
    assert.deepEqual(await availableModels(rpc), ["pb/pb-one"]);
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resume keeps the session's own provider visible", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  try {
    const seeded = await run(dir, ["-p", "hi"]);
    assert.equal(seeded.code, 0, seeded.stderr);
    const [sessionPath] = await findSessionFiles(join(dir, "sessions"));
    assert.ok(sessionPath, "expected a seeded session file");

    const rpc = startRpc(dir, ["--profile", "b"]);
    try {
      await rpc.request("switch_session", { sessionPath });
      const state = await until(async () => {
        const current = await rpc.request("get_state");
        return current.model.id === "pa-one" ? current : undefined;
      });
      assert.equal(state?.model.id, "pa-one");
      const visible = await until(async () => {
        const models = await availableModels(rpc);
        return models.includes("pb/pb-one") ? models : undefined;
      });
      assert.deepEqual(visible, ["pa/pa-one", "pa/pa-two", "pb/pb-one"]);
    } finally {
      rpc.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A provider with more models than the profile lists, a nested provider whose
// ids contain slashes, and a profile whose thinking level is not offered.
async function modelsFixture() {
  const dir = await mkdtemp(join(tmpdir(), "pi-profiles-test-"));
  const provider = (ids) => ({ baseUrl, api: "openai-completions", apiKey: "test", models: ids.map((id) => ({ id, reasoning: true })) });
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({ providers: { pc: provider(["pc-one", "pc-two", "pc-three"]), pn: provider(["anthropic/claude-nested"]) } }),
  );
  await writeFile(
    join(dir, "profile-presets.json"),
    JSON.stringify({
      narrow: {
        model: "pc/pc-one",
        thinking: "high",
        models: [
          { id: "pc-one", thinkingLevels: ["off", "high"], defaultThinking: "high" },
          { id: "pc-two", thinkingLevels: ["off", "low", "high"], defaultThinking: "low" },
        ],
      },
      nested: {
        model: "pn/anthropic/claude-nested",
        models: [{ id: "anthropic/claude-nested", thinkingLevels: ["off", "high"], defaultThinking: "high" }],
      },
      plain: { model: "pc/pc-three" },
      ghost: {
        model: "pc/ghost",
        models: [{ id: "ghost", thinkingLevels: ["off"], defaultThinking: "off" }],
      },
    }),
  );
  return dir;
}

test("narrows the provider to the profile's models", { skip }, async () => {
  const dir = await modelsFixture();
  try {
    const { code, stdout, stderr } = await run(dir, ["--profile", "narrow", "--list-models"]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /pc-one/);
    assert.match(stdout, /pc-two/);
    assert.doesNotMatch(stdout, /pc-three/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("applies the profile's thinking and each model's default", { skip, timeout: 120_000 }, async () => {
  const dir = await modelsFixture();
  const rpc = startRpc(dir, ["--profile", "narrow"]);
  try {
    const startup = await until(async () => {
      const state = await rpc.request("get_state");
      return state.model.id === "pc-one" && state.thinkingLevel === "high" ? state : undefined;
    });
    assert.equal(startup?.thinkingLevel, "high");
    assert.deepEqual(await availableModels(rpc), ["pc/pc-one", "pc/pc-two"]);

    await rpc.request("set_model", { provider: "pc", modelId: "pc-two" });
    const switched = await until(async () => {
      const state = await rpc.request("get_state");
      return state.model.id === "pc-two" && state.thinkingLevel === "low" ? state : undefined;
    });
    assert.equal(switched?.thinkingLevel, "low");
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("offers only the levels the profile lists", { skip, timeout: 120_000 }, async () => {
  const dir = await modelsFixture();
  const rpc = startRpc(dir, ["--profile", "narrow"]);
  try {
    await until(async () => {
      const state = await rpc.request("get_state");
      return state.model.id === "pc-one" && state.thinkingLevel === "high" ? state : undefined;
    });
    const seen = new Set();
    for (let step = 0; step < 5; step++) {
      await rpc.request("cycle_thinking_level");
      seen.add((await rpc.request("get_state")).thinkingLevel);
    }
    assert.deepEqual([...seen].sort(), ["high", "off"]);
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a thinking level the startup model does not offer", { skip }, async () => {
  const dir = await modelsFixture();
  await writeFile(
    join(dir, "profile-presets.json"),
    JSON.stringify({
      unoffered: {
        model: "pc/pc-one",
        thinking: "low",
        models: [{ id: "pc-one", thinkingLevels: ["off", "high"], defaultThinking: "high" }],
      },
    }),
  );
  try {
    const { code, stderr } = await run(dir, ["--profile", "unoffered", "-p", "hi"]);
    assert.equal(code, 1);
    assert.match(stderr, /Thinking level "low" for "unoffered" is not offered by "pc-one"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/profile narrows a profiled session and rolls back a failed switch", { skip, timeout: 120_000 }, async () => {
  const dir = await modelsFixture();
  const rpc = startRpc(dir, ["--profile", "plain"]);
  try {
    assert.deepEqual(await until(async () => {
      const models = await availableModels(rpc);
      return models.length === 3 ? models : undefined;
    }), ["pc/pc-one", "pc/pc-three", "pc/pc-two"]);

    await rpc.request("prompt", { message: "/profile narrow" });
    const switched = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pc-one" ? current : undefined;
    });
    assert.equal(switched?.thinkingLevel, "high");
    assert.deepEqual(await availableModels(rpc), ["pc/pc-one", "pc/pc-two"]);
    await rpc.request("set_model", { provider: "pc", modelId: "pc-two" });
    const defaults = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pc-two" && current.thinkingLevel === "low" ? current : undefined;
    });
    assert.equal(defaults?.thinkingLevel, "low");

    // The preset's model does not exist: the switch fails and the previous scope comes back.
    await rpc.request("prompt", { message: "/profile ghost" });
    const failed = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pc-two" ? current : undefined;
    });
    assert.equal(failed?.thinkingLevel, "low");
    assert.deepEqual(await availableModels(rpc), ["pc/pc-one", "pc/pc-two"]);
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("--thinking wins over the profile's thinking across /new", { skip, timeout: 120_000 }, async () => {
  const dir = await modelsFixture();
  const rpc = startRpc(dir, ["--profile", "narrow", "--thinking", "off"]);
  try {
    const startup = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pc-one" && current.thinkingLevel === "off" ? current : undefined;
    });
    assert.equal(startup?.thinkingLevel, "off");
    await rpc.request("new_session");
    const reapplied = await until(async () => {
      const current = await rpc.request("get_state");
      return current.model.id === "pc-one" && current.thinkingLevel === "off" ? current : undefined;
    });
    assert.equal(reapplied?.thinkingLevel, "off");
    assert.deepEqual(await availableModels(rpc), ["pc/pc-one", "pc/pc-two"]);
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("accepts a nested provider id in the model list", { skip }, async () => {
  const dir = await modelsFixture();
  try {
    const { code, stdout, stderr } = await run(dir, ["--profile", "nested", "-p", "hi"]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /MOCK-OK anthropic\/claude-nested/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicit profile selection renews the activation, implicit resume preserves it", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  let rpc;
  try {
    await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
      a: { model: "pa/pa-one" }, b: { model: "pb/pb-one", activationTimestamp: true },
    }));
    const first = await run(dir, ["--profile", "b", "-p", "hi"]);
    assert.equal(first.code, 0, first.stderr);
    const activation = requests.at(-1).activated;
    assert.match(activation, /^\d{10}$/);
    const [path] = await findSessionFiles(join(dir, "sessions"));
    assert.ok(path);
    await new Promise((resolve) => setTimeout(resolve, 1050));
    rpc = startRpc(dir, ["--session", path]);
    async function send() {
      const from = rpc.mark();
      await rpc.request("prompt", { message: "hi" });
      await rpc.waitFor((e) => e.type === "agent_settled", from);
      return requests.at(-1);
    }
    assert.equal((await send()).activated, activation);
    await rpc.request("prompt", { message: "/profile b" });
    assert.ok(Number((await send()).activated) > Number(activation));
    await rpc.request("prompt", { message: "/profile a" });
    const next = await send();
    assert.equal(next.model, "pa-one");
    assert.equal(next.activated, undefined);
    rpc.stop();
    const renewed = await run(dir, ["--session", path, "--profile", "b", "-p", "hi"]);
    assert.equal(renewed.code, 0, renewed.stderr);
    assert.ok(Number(requests.at(-1).activated) > Number(activation));
  } finally {
    rpc?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("tree navigation restores the branch activation and preserves a later clear on reload", { skip, timeout: 120_000 }, async () => {
  const dir = await fixture();
  let rpc;
  try {
    await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
      plain: { model: "pa/pa-one" },
      timed: { model: "pa/pa-one", activationTimestamp: true },
    }));
    // Expose tree navigation and reload through extension commands in RPC mode.
    const commands = join(dir, "tree-commands.js");
    await writeFile(commands, `
      export default function (pi) {
        pi.registerCommand("test-tree", {
          async handler(index, ctx) {
            const replies = ctx.sessionManager.getEntries().filter(e => e.message?.role === "assistant");
            await ctx.navigateTree(replies[Number(index)].id, { summarize: false });
          },
        });
        pi.registerCommand("test-reload", { handler: (_, ctx) => ctx.reload() });
      }
    `);
    rpc = startRpc(dir, ["-e", commands, "--model", "pa/pa-one"]);
    async function send() {
      const from = rpc.mark();
      const count = requests.length;
      await rpc.request("prompt", { message: "hi" });
      await rpc.waitFor((e) => e.type === "agent_settled", from);
      assert.ok(requests.length > count);
      assert.equal(requests.at(-1).model, "pa-one");
      return requests.at(-1).activated;
    }

    assert.equal(await send(), undefined);
    await rpc.request("prompt", { message: "/profile timed" });
    const activated = await send();
    assert.match(activated, /^\d{10}$/);

    await rpc.request("prompt", { message: "/test-tree 0" });
    const beforeSelection = await send();
    await rpc.request("prompt", { message: "/test-reload" });
    await rpc.request("prompt", { message: "/test-tree 1" });
    const afterSelection = await send();
    await rpc.request("prompt", { message: "/profile plain" });
    await rpc.request("prompt", { message: "/test-reload" });
    const afterClear = await send();

    assert.deepEqual(
      { beforeSelection, afterSelection, afterClear },
      { beforeSelection: undefined, afterSelection: activated, afterClear: undefined },
    );
  } finally {
    rpc?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
