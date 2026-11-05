import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startAgent, text } from "./support/acp-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const agentPath = path.join(here, "..", "bin", "zcode-cli-acp.mjs");
const fakePath = path.join(here, "support", "fake-zcode-cli.mjs");
const launcherPath = path.join(here, "..", "bin", "zcode-cli-acp");

function decrypt(enc, key) {
  const body = enc.slice("enc:v1:".length);
  const [ivB, tagB, ctB] = body.split(".");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64url"));
  d.setAuthTag(Buffer.from(tagB, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ctB, "base64url")), d.final()]).toString("utf8");
}

function setup(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-cli-acp-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-cli-cwd-"));
  const rec = path.join(dir, "record");
  fs.mkdirSync(rec);
  const builtin = path.join(dir, "builtin.json");
  fs.writeFileSync(builtin, JSON.stringify({ revision: 43, config: { providerConfigRules: { providerRules: [{ providerId: "account:zai-start-plan", config: { builtinModelIds: ["GLM-5.3-Flash"] } }] } } }));
  const appInfo = path.join(dir, "Info.plist");
  fs.writeFileSync(appInfo, '<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>3.17.2</string></dict></plist>');
  const db = path.join(dir, "cli.sqlite");
  fs.writeFileSync(db, "");
  const env = {
    HOME: dir,
    ZCODE_APP_INFO_PLIST: appInfo,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
    ZCODE_CLI_ENTRY: fakePath,
    ZCODE_CLI_HOME: path.join(dir, "cli-home"),
    ZCODE_CLI_DB: db,
    ZCODE_CLI_ACP_SESSIONS: path.join(dir, "sessions.json"),
    ZCODE_ACP_TRANSPORT: "cli",
    FAKE_ZCODE_RECORD: rec,
    FAKE_ZCODE_RESPONSE: "fake-response",
    FAKE_ZCODE_INPUT: "11",
    FAKE_ZCODE_OUTPUT: "7",
    FAKE_ZCODE_CACHE: "3",
    FAKE_ZCODE_SESSION_ID: "sess_fake_1",
    ...extraEnv,
  };
  const agent = startAgent(process.execPath, [agentPath], env);
  const turns = () =>
    fs
      .readdirSync(rec)
      .filter((f) => /^turn-\d+\.json$/.test(f))
      .sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(rec, f), "utf8")));
  return { dir, cwd, agent, rec, turns, env };
}
// The app-server transport (the default): one persistent `app-server` child per model data dir, prompts go through
// session/send and streamed session/event notifications.
function setupServer(extraEnv = {}) {
  const s = setup({ ZCODE_ACP_TRANSPORT: "appserver", ...extraEnv });
  s.rpc = () => {
    try {
      return fs.readFileSync(path.join(s.rec, "rpc.log"), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  return s;
}
const prompt = (agent, sessionId, t) => agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: t }] });

test("turn 1 argv and env, turn 2 resumes, usage and response, model dir after set_config_option", async () => {
  const { agent, cwd, turns, dir } = setup();
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const r1 = await prompt(agent, s.sessionId, "hello");
    assert.equal(r1.stopReason, "end_turn");
    assert.equal(text(agent.updates), "fake-response");
    const usage = agent.updates.find((u) => u.sessionUpdate === "usage_update");
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 7);
    assert.equal(usage.cacheReadTokens, 3);
    const t1 = turns()[0];
    const joined1 = t1.argv.join(" ");
    assert.ok(t1.argv.includes("-p"));
    assert.ok(t1.argv.includes("--json"));
    assert.ok(joined1.includes("--mode yolo"));
    assert.ok(joined1.includes(`--cwd ${cwd}`));
    assert.equal(t1.env.ZCODE_DATA_BASE_DIR, path.join(dir, "cli-home", "GLM-5.3-Flash"));
    assert.equal(t1.env.HOME, dir);
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3" });
    agent.updates.length = 0;
    const r2 = await prompt(agent, s.sessionId, "again");
    assert.equal(r2.stopReason, "end_turn");
    const t2 = turns()[1];
    assert.ok(t2.argv.join(" ").includes("--resume sess_fake_1"));
    assert.equal(t2.env.ZCODE_DATA_BASE_DIR, path.join(dir, "cli-home", "GLM-5.3"));
    assert.equal(t2.env.HOME, dir);
  } finally {
    agent.close();
  }
});

test("pretty-printed CLI JSON (FAKE_ZCODE_PRETTY=1) still yields the response and usage", async () => {
  const { agent, cwd } = setup({ FAKE_ZCODE_PRETTY: "1", FAKE_ZCODE_RESPONSE: "pretty-ok", FAKE_ZCODE_INPUT: "5" });
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const r = await prompt(agent, s.sessionId, "hi");
    assert.equal(r.stopReason, "end_turn");
    assert.equal(text(agent.updates), "pretty-ok");
    const usage = agent.updates.find((u) => u.sessionUpdate === "usage_update");
    assert.equal(usage.inputTokens, 5);
  } finally {
    agent.close();
  }
});

test("a 20000-character prompt is passed with --attach and the file is removed after the turn", async () => {
  const { agent, cwd, turns } = setup();
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const long = "L".repeat(20000);
    const r = await prompt(agent, s.sessionId, long);
    assert.equal(r.stopReason, "end_turn");
    const t1 = turns()[0];
    const i = t1.argv.indexOf("--attach");
    assert.ok(i >= 0);
    const file = t1.argv[i + 1];
    assert.equal(t1.attachText, long);
    assert.equal(fs.existsSync(file), false);
  } finally {
    agent.close();
  }
});

test("session/cancel during a sleeping turn returns cancelled and the fake process is gone", async () => {
  const { agent, cwd, turns } = setup({ FAKE_ZCODE_SLEEP_MS: "20000" });
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const p = prompt(agent, s.sessionId, "slow");
    let rec;
    for (let i = 0; i < 50 && !rec; i++) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        rec = turns()[0];
      } catch {}
    }
    assert.ok(rec?.pid, "fake CLI should have recorded a pid");
    agent.notify("session/cancel", { sessionId: s.sessionId });
    const r = await p;
    assert.equal(r.stopReason, "cancelled");
    await new Promise((x) => setTimeout(x, 200));
    let alive = true;
    try {
      process.kill(rec.pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false);
  } finally {
    agent.close();
  }
});

test("set-key writes encrypted credentials per model and never prints the dummy key", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-cli-key-"));
  const dummy = "dummy-coding-plan-key-TEST-not-real";
  const child = spawn(process.execPath, [agentPath, "set-key"], {
    env: { ...process.env, HOME: dir, ZCODE_CLI_HOME: path.join(dir, "cli-home") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end(dummy + "\n");
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
  assert.equal(stdout.includes(dummy), false);
  assert.equal(stderr.includes(dummy), false);
  const key = crypto.createHash("sha256").update(`zcode-credential-fallback:${os.platform()}:${dir}:${os.userInfo().username}`).digest();
  const identity = "key-" + crypto.createHash("sha256").update(dummy).digest("hex").slice(0, 24);
  for (const modelId of ["GLM-5.3-Flash", "GLM-5.3"]) {
    const file = path.join(dir, "cli-home", modelId, ".zcode", "v2", "credentials.json");
    const st = fs.statSync(file);
    assert.equal(st.mode & 0o777, 0o600);
    const creds = JSON.parse(fs.readFileSync(file, "utf8"));
    const keys = Object.keys(creds);
    assert.equal(keys.length, 3);
    assert.ok(keys.every((k) => k.startsWith("account-provider:")));
    assert.ok(Object.values(creds).every((v) => String(v).startsWith("enc:v1:")));
    const plain = Object.fromEntries(Object.entries(creds).map(([k, v]) => [k, decrypt(v, key)]));
    const values = Object.values(plain);
    assert.ok(values.includes("manual"));
    assert.ok(values.includes(identity));
    assert.ok(values.includes(dummy));
  }
});

test("launcher exists next to the agent", () => {
  assert.equal(fs.existsSync(launcherPath), true);
});

// A value encrypted the way ZCode and set-key encrypt credentials (AES-256-GCM, fallback key of platform + HOME + user).
function encValue(plain, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `enc:v1:${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ct.toString("base64url")}`;
}
function credentialKeyOf(dir) {
  return crypto.createHash("sha256").update(`zcode-credential-fallback:${os.platform()}:${dir}:${os.userInfo().username}`).digest();
}
// The stores a GLM-5.3-Flash-Free turn needs: the app's zcodejwttoken and the Coding Plan key of the GLM-5.3-Flash key store.
function seedFreeStores(dir, { appToken = true, key = true } = {}) {
  const credentialKey = credentialKeyOf(dir);
  fs.mkdirSync(path.join(dir, ".zcode", "v2"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".zcode", "v2", "telemetry-state.json"), JSON.stringify({ deviceMid: "00000000-0000-4000-8000-000000000001" }));
  if (appToken) {
    fs.mkdirSync(path.join(dir, ".zcode", "v2"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".zcode", "v2", "credentials.json"), JSON.stringify({ zcodejwttoken: encValue("dummy-app-jwt-not-real", credentialKey) }));
  }
  if (key) {
    const v2 = path.join(dir, "cli-home", "GLM-5.3-Flash", ".zcode", "v2");
    fs.mkdirSync(v2, { recursive: true });
    fs.writeFileSync(path.join(v2, "credentials.json"), JSON.stringify({ "account-provider:coding-plan:account:acc:api-key": encValue("dummyid.dummysecret", credentialKey) }), { mode: 0o600 });
  }
}

test("a turn on GLM-5.3-Flash-Free writes the Start Plan provider_config (0600) into <CLI_HOME>/start-plan", async () => {
  const { agent, cwd, dir, turns } = setup();
  seedFreeStores(dir);
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3-Flash-Free" });
    const r = await prompt(agent, s.sessionId, "free turn");
    assert.equal(r.stopReason, "end_turn");
    assert.equal(text(agent.updates), "fake-response");
    assert.equal(turns()[0].env.ZCODE_DATA_BASE_DIR, path.join(dir, "cli-home", "start-plan"));
    const configFile = path.join(dir, "cli-home", "start-plan", ".zcode", "v2", "provider_config.json");
    const blob = fs.readFileSync(configFile, "utf8");
    assert.equal(JSON.parse(blob).config.defaultModelSelection.providerId, "account:zai-start-plan");
    assert.equal(blob.includes("dummy-app-jwt-not-real"), false);
    assert.equal(blob.includes("dummyid.dummysecret"), false);
    assert.equal(fs.statSync(configFile).mode & 0o077, 0, "provider_config.json is private (0600)");
  } finally {
    agent.close();
  }
});

test("a GLM-5.3-Flash-Free turn without a readable app token fails naming the missing piece", async () => {
  const { agent, cwd, dir } = setup();
  seedFreeStores(dir, { appToken: false });
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3-Flash-Free" });
    await assert.rejects(prompt(agent, s.sessionId, "free turn"), /zcodejwttoken/);
  } finally {
    agent.close();
  }
});

// A Coding Plan key store for an arbitrary paid model dir, the layout `zcode-cli-acp set-key` leaves.
function seedKey(dir, model, plain = "dummyid.dummysecret") {
  const v2 = path.join(dir, "cli-home", model, ".zcode", "v2");
  fs.mkdirSync(v2, { recursive: true });
  fs.writeFileSync(path.join(v2, "credentials.json"), JSON.stringify({ "account-provider:coding-plan:account:acc:api-key": encValue(plain, credentialKeyOf(dir)) }), { mode: 0o600 });
}

test("app-server: a turn is a session/send on one persistent child; a second prompt reuses session and process", async () => {
  const { agent, cwd, dir, turns, rpc } = setupServer();
  seedKey(dir, "GLM-5.3-Flash");
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const r1 = await prompt(agent, s.sessionId, "hello");
    assert.equal(r1.stopReason, "end_turn");
    assert.equal(text(agent.updates), "fake-response");
    const usage = agent.updates.find((u) => u.sessionUpdate === "usage_update");
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 7);
    const t1 = turns()[0];
    assert.equal(t1.method, "session/send");
    assert.equal(t1.params.sessionId, "sess_fake_1");
    assert.equal(t1.params.content, "hello");
    assert.equal(t1.params.modelSelection.modelId, "GLM-5.3-Flash");
    assert.equal(t1.params.modelSelection.providerId, "bb-coding-plan");
    assert.equal(t1.env.ZCODE_DATA_BASE_DIR, path.join(dir, "cli-home", "GLM-5.3-Flash"));
    const methods1 = rpc().map((l) => l.split(" ")[0]);
    assert.deepEqual(methods1.filter((m) => m === "session/create").length, 1);
    assert.ok(methods1.includes("session/subscribe"));
    agent.updates.length = 0;
    const r2 = await prompt(agent, s.sessionId, "again");
    assert.equal(r2.stopReason, "end_turn");
    assert.equal(turns().length, 2);
    assert.equal(turns()[1].params.content, "again");
    const methods2 = rpc().map((l) => l.split(" ")[0]);
    assert.deepEqual(methods2.filter((m) => m === "session/create").length, 1, "the warm turn must not recreate the session");
    assert.equal(turns()[1].pid, turns()[0].pid, "the warm turn must reuse the same app-server process");
  } finally {
    agent.close();
  }
});

test("app-server: switching models runs the turn on the other model's data dir and personal bb-coding-plan provider", async () => {
  const { agent, cwd, dir, turns } = setupServer();
  seedKey(dir, "GLM-5.3-Flash");
  seedKey(dir, "GLM-5.3");
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    await prompt(agent, s.sessionId, "one");
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3" });
    const r = await prompt(agent, s.sessionId, "two");
    assert.equal(r.stopReason, "end_turn");
    const t2 = turns()[1];
    assert.equal(t2.env.ZCODE_DATA_BASE_DIR, path.join(dir, "cli-home", "GLM-5.3"));
    assert.equal(t2.params.modelSelection.modelId, "GLM-5.3");
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "cli-home", "GLM-5.3", ".zcode", "v2", "provider_config.json"), "utf8"));
    const rule = cfg.config.providerConfigRules.providerRules.find((x) => x.providerId === "bb-coding-plan");
    assert.equal(rule.config.access.apiKey, "dummyid.dummysecret");
    assert.equal(rule.config.api.baseUrl, "https://api.z.ai/api/anthropic");
    assert.equal(fs.statSync(path.join(dir, "cli-home", "GLM-5.3", ".zcode", "v2", "provider_config.json")).mode & 0o077, 0);
  } finally {
    agent.close();
  }
});

test("app-server: tool.updated events become tool_call updates and the permission ask is relayed to the client", async () => {
  const { agent, cwd, dir } = setupServer({ FAKE_ZCODE_TOOL: "1", FAKE_ZCODE_PERMISSION: "1" });
  seedKey(dir, "GLM-5.3-Flash");
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const r = await prompt(agent, s.sessionId, "use a tool");
    assert.equal(r.stopReason, "end_turn");
    const call = agent.updates.find((u) => u.sessionUpdate === "tool_call");
    assert.equal(call.toolCallId, "call_fake_1");
    assert.equal(call.title, "Bash");
    const done = agent.updates.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
    assert.equal(done.toolCallId, "call_fake_1");
    assert.equal(text(agent.updates), "fake-response");
  } finally {
    agent.close();
  }
});

test("app-server: session/cancel stops the turn through session/stop and answers cancelled", async () => {
  const { agent, cwd, dir, rpc } = setupServer({ FAKE_ZCODE_SLEEP_MS: "20000" });
  seedKey(dir, "GLM-5.3-Flash");
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    const p = prompt(agent, s.sessionId, "slow");
    for (let i = 0; i < 50 && !rpc().some((l) => l.startsWith("session/send")); i++) await new Promise((r) => setTimeout(r, 50));
    agent.notify("session/cancel", { sessionId: s.sessionId });
    const r = await p;
    assert.equal(r.stopReason, "cancelled");
    assert.ok(rpc().some((l) => l.startsWith("session/stop")));
  } finally {
    agent.close();
  }
});

test("app-server: a Free turn uses the builtin account Start Plan without secrets in provider_config", async () => {
  const { agent, cwd, dir, turns } = setupServer();
  seedFreeStores(dir);
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3-Flash-Free" });
    const r = await prompt(agent, s.sessionId, "free turn");
    assert.equal(r.stopReason, "end_turn");
    const t = turns()[0];
    assert.equal(t.env.ZCODE_DATA_BASE_DIR, path.join(dir, "cli-home", "start-plan"));
    assert.equal(t.params.modelSelection.providerId, "account:zai-start-plan");
    assert.equal(t.params.modelSelection.modelId, "GLM-5.3-Flash");
    const blob = fs.readFileSync(path.join(dir, "cli-home", "start-plan", ".zcode", "v2", "provider_config.json"), "utf8");
    assert.equal(JSON.parse(blob).config.defaultModelSelection.providerId, "account:zai-start-plan");
    assert.equal(blob.includes("dummy-app-jwt-not-real"), false);
    assert.equal(blob.includes("dummyid.dummysecret"), false);
  } finally {
    agent.close();
  }
});

test("app-server: a Free turn needs no Coding Plan key", async () => {
  const { agent, cwd, dir } = setupServer();
  seedFreeStores(dir, { key: false });
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3-Flash-Free" });
    assert.equal((await prompt(agent, s.sessionId, "free turn")).stopReason, "end_turn");
  } finally {
    agent.close();
  }
});

test("app-server: Free refreshes runtime auth every turn and refuses captcha-retry without a request", async () => {
  for (const reason of ["model-request", "captcha-retry"]) {
    const d = setupServer({ FAKE_ZCODE_AUTH: "1", FAKE_ZCODE_AUTH_REASON: reason });
    seedFreeStores(d.dir, { key: false });
    try {
      await d.agent.request("initialize", { protocolVersion: 1 });
      const s = await d.agent.request("session/new", { cwd: d.cwd, mcpServers: [] });
      await d.agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3-Flash-Free" });
      if (reason === "captcha-retry") await assert.rejects(prompt(d.agent, s.sessionId, "hello"), /Open ZCode/);
      else {
        await prompt(d.agent, s.sessionId, "first");
        await prompt(d.agent, s.sessionId, "second");
        assert.equal(d.turns()[0].env.ZCODE_APP_VERSION, "3.17.2");
      }
      const auth = fs.readFileSync(path.join(d.rec, "auth.log"), "utf8").trim().split("\n").map(JSON.parse);
      assert.equal(auth.length, reason === "captcha-retry" ? 1 : 2);
      for (const a of auth) assert.deepEqual(a, reason === "captcha-retry" ? { headersApplied: false, apiKeyPresent: false, headerNames: [] } : { headersApplied: true, apiKeyPresent: true, headerNames: ["X-Device-Mid"] });
    } finally { d.agent.close(); }
  }
});

test("installed ZCode builtin Start Plan sends native source headers to a local fixture, without contacting Z.ai", { skip: !fs.existsSync("/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"), timeout: 30000 }, async () => {
  const d = setupServer();
  d.agent.close();
  seedFreeStores(d.dir, { key: false });
  const resources = "/Applications/ZCode.app/Contents/Resources";
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    if (!req.url.includes("messages")) { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ code: 0, data: {} })); }
    requests.push(req.headers);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const events = [
      ["message_start", { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "GLM-5.3-Flash", usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const builtin = JSON.parse(fs.readFileSync(path.join(resources, "config/provider/zcode-builtin.json")));
  const rule = builtin.config.providerConfigRules.providerRules.find((r) => r.providerId === "account:zai-start-plan");
  assert.deepEqual(rule.config.access, { type: "zhipu-account", mode: "start-plan", accountType: "zai" });
  rule.config.api.baseUrl = origin + "/api/v1/zcode-plan/anthropic";
  fs.writeFileSync(d.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, JSON.stringify(builtin));
  const agent = startAgent(process.execPath, [agentPath], { ...d.env, ZCODE_CLI_ENTRY: path.join(resources, "glm/zcode.cjs"), ZCODE_BASE_URL: origin });
  try {
    await agent.request("initialize", { protocolVersion: 1 });
    const s = await agent.request("session/new", { cwd: d.cwd, mcpServers: [] });
    await agent.request("session/set_config_option", { sessionId: s.sessionId, configId: "model", value: "GLM-5.3-Flash-Free" });
    assert.equal((await prompt(agent, s.sessionId, "Reply OK")).stopReason, "end_turn");
    assert.equal(text(agent.updates), "OK");
    assert.equal(requests.length, 1);
    const h = requests[0];
    for (const name of ["authorization", "user-agent", "x-zcode-app-version", "http-referer", "x-title", "x-platform", "x-release-channel", "x-client-language", "x-client-timezone", "x-os-category", "x-os-version", "x-device-mid"]) assert.ok(h[name], name);
    assert.equal(h["authorization"], "Bearer dummy-app-jwt-not-real");
    assert.equal(h["x-zcode-app-version"], "3.17.2");
    assert.match(h["user-agent"], /^ZCode\/3\.17\.2(?: |$)/); // the bundled AI SDK appends its own truthful runtime suffix
    assert.equal(h["x-title"], "Z Code@electron");
    assert.equal(h["x-platform"], `${process.platform}-${os.arch()}`);
    assert.equal(h["x-os-version"], os.release());
    assert.equal(h["x-device-mid"], "00000000-0000-4000-8000-000000000001");
  } finally { agent.close(); server.closeAllConnections(); server.close(); }
});
