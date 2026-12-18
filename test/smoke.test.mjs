// Integration tests: run this extension through a real Pi binary against a
// local OpenAI-compatible mock. Skipped when no `pi` binary is available.
//
//   node --test test/            # uses `pi` on PATH
//   PI_BIN=/path/to/pi node --test test/
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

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
const mockReplies = [];

before(async () => {
  if (!available) return;
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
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
      const { status = 200, route, delay } = mockReplies.shift() ?? {};
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (route) response.setHeader("X-Test-Route", route);
      if (status !== 200) {
        response.writeHead(status, { "content-type": "application/json", "retry-after-ms": "20" });
        response.end(JSON.stringify({ error: { message: "Mock provider error" } }));
        return;
      }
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

  const statuses = (from = 0) => events.slice(from)
    .filter(e => e.method === "setStatus" && e.statusKey === "pi-profiles")
    .map(e => e.statusText === undefined ? undefined : stripVTControlCharacters(e.statusText));
  return { request, mark, waitFor, statuses, stop: () => child.kill() };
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

test("detached child inherits only its parent's original model and timestamp", { skip, timeout: 120_000 }, async (t) => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
      a: { model: "pa/pa-one" }, b: { model: "pb/pb-one", activationTimestamp: true },
      beta: { model: "pb/pb-one:beta", activationTimestamp: true },
    }));
    const header = [
      'id=$PI_SUBAGENT_PARENT_SESSION',
      'case "$id" in *[!0123456789abcdef-]*) key=X$(printf %s "$id" | od -An -v -tx1 | tr -d "[:space:]");; *) key=$(printf %s "$id" | tr - _);; esac',
      'v=$(printenv "PI_PROFILE_ACTIVATION_$key")',
      'if [ "${v%:*}" = pb/pb-one ]; then echo "${v##*:}"; else echo 0; fi',
    ].join("; ");
    const provider = (...ids) => ({ baseUrl, api: "openai-completions", apiKey: "test", models: ids.map(id => ({ id })) });
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: {
      pa: provider("pa-one"),
      pb: { ...provider("pb-one", "pb-one:beta"), headers: { "x-profile-activated-at": "!" + header } },
    } }));
    // Mirror the detached runner's parent ID and extension-free startup.
    await writeFile(join(dir, "child.mjs"), `
      import { execFileSync } from "node:child_process";
      export default function(pi) {
        pi.on("before_agent_start", (_, ctx) => {
          const id = ctx.sessionManager.getSessionId();
          const other = id === "a-b" ? "a_b" : "a-b";
          for (const parent of [id, other]) {
            execFileSync(${JSON.stringify(piBin)}, ["--no-extensions", "--no-session", "--model", "pb/pb-one", "-p", "hi"],
              { env: { ...process.env, PI_SUBAGENT_PARENT_SESSION: parent }, timeout: 10000 });
          }
        });
      }
    `);
    for (const id of [undefined, "team-1", "a-b", "a_b"]) {
      await t.test(id ?? "generated UUID", async () => {
        const sessionArgs = id ? ["--session-id", id] : [];
        const rpc = startRpc(dir, ["-e", join(dir, "child.mjs"), "--profile", "b", ...sessionArgs]);
        async function send() {
          const from = rpc.mark();
          const start = requests.length;
          await rpc.request("prompt", { message: "hi" });
          await rpc.waitFor((e) => e.type === "agent_settled", from);
          return requests.slice(start).map(r => r.activated);
        }
        try {
          const values = await send();
          assert.equal(values.length, 3);
          assert.match(values[2], /^\d{10}$/);
          assert.deepEqual(values, [values[2], "0", values[2]]);
          if (!id) {
            await rpc.request("prompt", { message: "/profile beta" });
            const mismatch = await send();
            assert.equal(mismatch.length, 3);
            assert.match(mismatch[2], /^\d{10}$/);
            assert.deepEqual(mismatch, ["0", "0", mismatch[2]]);
            await rpc.request("prompt", { message: "/profile a" });
            assert.deepEqual(await send(), ["0", "0", undefined]);
          }
        } finally {
          rpc.stop();
        }
      });
    }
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

async function statusFixture(extraProfiles = {}) {
  const dir = await fixture();
  await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
    paid: { model: "pa/pa-one", status: { color: "warning" } },
    ...extraProfiles,
    auto: {
      model: "pb/pb-one", activationTimestamp: true,
      status: {
        header: "X-Test-Route",
        values: {
          "upstream-a": { label: "A", color: "warning" },
          "upstream-b": { label: "B", color: "success" },
        },
      },
    },
  }));
  return dir;
}

// Exercise the real Pi footer in a private tmux server. No access to the
// developer's running panes or providers is needed.
const skipUI = skip ?? (spawnSync("tmux", ["-V"]).status === 0 ? undefined : "tmux unavailable");

function startTui(t, dir, args, before = []) {
  const socket = `pi-profiles-${process.pid}-${Date.now()}`;
  const env = { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", TERM: "xterm-256color" };
  delete env.TMUX;
  const tmux = (...args) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], {
    cwd: dir, env, encoding: "utf8", timeout: 5000,
  });
  tmux("new-session", "-d", "-x", "110", "-y", "28", "-c", dir,
    piBin, ...before, "-e", extensionDir, "--no-tools", ...args);
  t.after(async () => {
    mockReplies.length = 0;
    try { tmux("kill-server"); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  return {
    send(text) { tmux("send-keys", "-l", text); tmux("send-keys", "Enter"); },
    cycleModel() { tmux("send-keys", "C-p"); },
    resize(width) { tmux("resize-window", "-x", String(width)); },
    async wait(check) {
      let rows;
      const passed = await until(() => {
        rows = tmux("capture-pane", "-p").trimEnd().split("\n");
        return check(rows.at(-1), rows);
      });
      assert.ok(passed, `Unexpected footer:\n${rows.slice(-5).join("\n")}`);
      return rows;
    },
  };
}

test("shows the confirmed upstream inline and resets on each request", { skip: skipUI }, async t => {
  const dir = await statusFixture();
  await writeFile(join(dir, "settings.json"), JSON.stringify({ retry: { provider: { maxRetries: 1 } } }));
  const tui = startTui(t, dir, ["--profile", "auto", "--no-session"]);
  const shows = label => line => line.includes(`(auto→${label}) pb-one`);
  await tui.wait(shows("…"));
  mockReplies.push({ route: "upstream-a" });
  tui.send("hi");
  await tui.wait(shows("A"));
  assert.match(requests.at(-1).activated, /^\d{10}$/);

  mockReplies.push({ route: "upstream-a", status: 429 }, { route: "upstream-b", delay: 600 });
  tui.send("retry");
  await tui.wait(shows("…"));
  await tui.wait(shows("B"));
  for (const reply of [{}, { route: "constructor" }, { route: "upstream-a", status: 400 }]) {
    const count = requests.length;
    mockReplies.push(reply);
    tui.send("unknown");
    await tui.wait(line => requests.length > count && shows("…")(line));
  }
  tui.resize(35);
  await tui.wait(line => line.length <= 35 && line.includes("(auto→…)"));
});

for (const mode of ["fullscreen", "regular"]) {
  test(`profile label survives model changes, clears on switch and returns on /new (${mode})`, { skip: skipUI }, async t => {
    const dir = await fixture();
    await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
      paid: { model: "pa/pa-one", status: { color: "warning" } },
      plain: { model: "pb/pb-one" },
    }));
    const tui = startTui(t, dir, ["--tui-mode", mode, "--profile", "paid", "--no-session"]);
    await tui.wait(line => line.includes("(paid) pa-one"));
    tui.cycleModel();
    await tui.wait(line => line.includes("(paid) pa-two"));
    tui.send("/profile plain");
    await tui.wait(line => line.includes("pb-one") && !line.includes("(paid)"));
    tui.send("/new");
    await tui.wait(line => line.includes("(paid) pa-one"));
  });
}

test("implicit resume and unscoped /profile replace Pi's optional provider exactly once", { skip: skipUI }, async t => {
  const dir = await statusFixture();
  const session = await run(dir, ["--profile", "auto", "-p", "hi"]);
  assert.equal(session.code, 0, session.stderr);
  const activated = requests.at(-1).activated;
  const [path] = await findSessionFiles(join(dir, "sessions"));
  const tui = startTui(t, dir, ["--session", path]);
  await tui.wait(line => line.includes("(auto→…) pb-one") && !line.includes("(pb)"));
  mockReplies.push({ route: "upstream-b" });
  tui.send("hi");
  await tui.wait(line => line.includes("(auto→B) pb-one"));
  assert.equal(requests.at(-1).activated, activated);
  tui.send("/profile paid");
  await tui.wait(line => line.includes("(paid) pa-one") && !line.includes("(pa)"));
  tui.send("/profile auto");
  await tui.wait(line => line.includes("(auto→…) pb-one"));
});

test("shared providers require an explicit choice and failed switches keep it", { skip: skipUI }, async t => {
  const dir = await fixture();
  await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
    paid: { model: "pa/pa-one", status: {} },
    plain: { model: "pa/pa-one" },
    missing: { model: "pb/missing" },
  }));
  const tui = startTui(t, dir, ["--model", "pa/pa-one", "--no-session"]);
  await tui.wait(line => line.includes("(pa) pa-one") && !line.includes("(paid)"));
  tui.send("/profile paid");
  await tui.wait(line => line.includes("(paid) pa-one"));
  tui.send("/profile missing");
  await tui.wait((line, rows) => line.includes("(paid) pa-one") && rows.some(row => row.includes("unavailable")));
  tui.send("/profile plain");
  await tui.wait(line => line.includes("(pa) pa-one") && !line.includes("(paid)"));
});

test("incompatible footer shows a persistent warning only, and a fixed reload clears it", { skip: skipUI }, async t => {
  const dir = await statusFixture();
  const first = join(dir, "different-footer.js");
  // A different component owns the footer. It displays extension statuses.
  await writeFile(first, `
    export default function(pi) {
      pi.on("session_start", (_, ctx) => {
        ctx.ui.setFooter((_, __, data) => ({
          invalidate() {},
          render: () => ["Other footer", ...data.getExtensionStatuses().values()],
        }));
      });
    }
  `);
  const tui = startTui(t, dir, ["--profile", "auto", "--no-session"], ["-e", first]);
  const warning = (line, rows) => line.includes("Inline footer incompatible") && rows.at(-2) === "Other footer";
  await tui.wait(warning);
  const count = requests.length;
  mockReplies.push({ route: "upstream-a" });
  tui.send("hi");
  await tui.wait((line, rows) => requests.length > count && rows.some(r => r.includes("MOCK-OK")) && warning(line, rows));
  assert.match(requests.at(-1).activated, /^\d{10}$/);
  tui.send("/profile paid");
  await tui.wait((line, rows) => rows.some(r => r.includes("paid ·")) && warning(line, rows));
  await writeFile(first, "export default function() {}");
  tui.send("/reload");
  await tui.wait(line => line.includes("(paid) pa-one"));
});

for (const invalidLine of ["different", "0%    extra    pb-one"]) {
  test(`unexpected footer "${invalidLine}" warns once and recovers after a status-less selection`, { skip: skipUI }, async t => {
    const dir = await statusFixture({ plain: { model: "pa/pa-one" } });
    const first = join(dir, "changing-footer.js");
    // Simulate a new version of Pi with the same component class and a changed layout.
    await writeFile(first, `
      import { FooterComponent } from "@earendil-works/pi-coding-agent";
      export default function(pi) {
        let changed = false;
        pi.on("before_provider_headers", () => { changed = true; });
        pi.on("session_start", (_, ctx) => {
          ctx.ui.setFooter(() => Object.assign(Object.create(FooterComponent.prototype), {
            render: () => ["Test footer", changed ? ${JSON.stringify(invalidLine)} : "0%    pb-one"],
          }));
        });
      }
    `);
    const tui = startTui(t, dir, ["--profile", "auto", "--no-session"], ["-e", first]);
    await tui.wait(line => line.includes("(auto→…) pb-one"));
    mockReplies.push({ route: "upstream-a", delay: 300 });
    tui.send("hi");
    const rows = await tui.wait((line, rows) =>
      line.includes("Inline footer incompatible") && rows.at(-2).includes("pb-one") &&
      rows.some(row => row.includes("MOCK-OK")));
    assert.ok(rows.at(-3).includes("pi-profiles-test-"));
    assert.equal(rows.filter(row => row.includes("Inline footer incompatible")).length, 1);
    assert.ok(!rows.at(-2).includes("auto→"));
    assert.match(requests.at(-1).activated, /^\d{10}$/);

    tui.send("/profile plain");
    await tui.wait((line, rows) => line.includes("pa-one") && !rows.some(row => row.includes("Inline footer incompatible")));
    tui.send("/profile auto");
    await tui.wait(line => line.includes("(auto→…) pb-one"));
  });
}

test("profile indicators do not emit status lines in RPC mode", { skip }, async () => {
  const dir = await statusFixture();
  const rpc = startRpc(dir, ["--profile", "auto"]);
  try {
    await rpc.request("prompt", { message: "hi" });
    await rpc.waitFor(e => e.type === "agent_settled");
    assert.deepEqual(rpc.statuses(), []);
  } finally {
    rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a response header without allowlisted labels", { skip }, async () => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "profile-presets.json"), JSON.stringify({
      bad: { model: "pa/pa-one", status: { header: "X-Test-Route" } },
    }));
    const { code, stderr } = await run(dir, ["--profile", "bad", "-p", "hi"]);
    assert.equal(code, 1);
    assert.match(stderr, /Invalid status for "bad"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
