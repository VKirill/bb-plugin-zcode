#!/usr/bin/env node
// Fake bundled ZCode CLI for tests. Records argv/env, optionally sleeps, prints one --json object.
// With the `app-server` argument it speaks the app-server JSON-RPC protocol over stdio instead: session/create, resume,
// setMode, subscribe, send (streams part.delta/tool.updated events then turn.completed), stop, refreshRegistry.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const argv = process.argv.slice(2);

const recDirEarly = process.env.FAKE_ZCODE_RECORD;
if (argv[0] === "app-server") {
  if (!recDirEarly) {
    process.stderr.write("FAKE_ZCODE_RECORD is required\n");
    process.exit(2);
  }
  fs.mkdirSync(recDirEarly, { recursive: true });
  const sendN = () => fs.readdirSync(recDirEarly).filter((f) => /^turn-\d+\.json$/.test(f)).length + 1;
  const sessionId = process.env.FAKE_ZCODE_SESSION_ID || "sess_fake_1";
  const sleepMs = Number(process.env.FAKE_ZCODE_SLEEP_MS || 0);
  const reply = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const event = (sid, seq, type, payload) => reply({ method: "session/event", params: { deliveryKind: "desktop-continuous", eventId: `ev_${seq}`, sessionId: sid, seq, timestamp: Date.now(), turnId: "turn_fake", type, payload } });
  let seq = 0;
  let srvReq = 0;
  const usage = () => ({ inputTokens: Number(process.env.FAKE_ZCODE_INPUT || 11), outputTokens: Number(process.env.FAKE_ZCODE_OUTPUT || 7), cacheReadTokens: Number(process.env.FAKE_ZCODE_CACHE || 3) });
  const creates = new Map();
  const turnRecord = (params) =>
    fs.writeFileSync(
      path.join(recDirEarly, `turn-${sendN()}.json`),
      JSON.stringify({ method: "session/send", params, workspace: creates.get("last") || null, env: { ZCODE_DATA_BASE_DIR: process.env.ZCODE_DATA_BASE_DIR || "", HOME: process.env.HOME || "", ZCODE_APP_VERSION: process.env.ZCODE_APP_VERSION }, pid: process.pid }),
    );
  async function runTurnEvents(sid) {
    if (process.env.FAKE_ZCODE_AUTH === "1") {
      const rid = `srv-${++srvReq}`;
      pendingAuth.set(rid, sid);
      reply({ id: rid, method: "interaction/requestProviderRuntimeHeaders", params: { sessionId: sid, providerId: "account:zai-start-plan", reason: process.env.FAKE_ZCODE_AUTH_REASON || "model-request" } });
      return;
    }
    if (process.env.FAKE_ZCODE_PERMISSION === "1") {
      const rid = `srv-${++srvReq}`;
      reply({ id: rid, method: "interaction/requestPermission", params: { sessionId: sid, toolCallId: "call_perm_1", toolName: "Bash", input: { command: "echo hi" } } });
      // the answer is awaited by the line handler below; the turn continues only on allow
      pendingPerms.set(rid, (decision) => runToolAndText(sid, decision === "allow"));
      return;
    }
    runToolAndText(sid, true);
  }
  async function runToolAndText(sid, allowed) {
    const text = process.env.FAKE_ZCODE_RESPONSE || "fake-response";
    if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
    if (stopped.has(sid)) return;
    if (process.env.FAKE_ZCODE_TOOL === "1" && allowed) {
      event(sid, ++seq, "tool.updated", { toolCallId: "call_fake_1", toolName: "Bash", kind: "scheduled", inputOmitted: true });
      event(sid, ++seq, "tool.updated", { toolCallId: "call_fake_1", toolName: "Bash", kind: "started", startedAt: Date.now() });
      event(sid, ++seq, "tool.updated", { toolCallId: "call_fake_1", toolName: "Bash", kind: "completed", result: { success: true, content: "hi" } });
    }
    for (const piece of text.split(/(?<=.{4})/)) event(sid, ++seq, "part.delta", { assistantMessageId: "msg_fake", partId: "part_fake", delta: piece, done: false, kind: "text_delta" });
    const quota = process.env.FAKE_ZCODE_QUOTA === "1";
    const resultType = process.env.FAKE_ZCODE_RESULT_TYPE || (quota ? "error_during_execution" : "success");
    event(sid, ++seq, "turn.completed", { response: quota ? "ProviderBusinessError: exceed quota limit" : text, tokenCount: 11, usage: usage(), toolCallCount: 0, duration: 1, resultType });
  }
  const pendingPerms = new Map();
  const pendingAuth = new Map();
  const stopped = new Set();
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      if (pendingAuth.has(msg.id)) {
        const sid = pendingAuth.get(msg.id);
        pendingAuth.delete(msg.id);
        const auth = msg.result?.requestAuth;
        // The fixture records only presence/names; even test credentials never enter its logs.
        fs.appendFileSync(path.join(recDirEarly, "auth.log"), JSON.stringify({ headersApplied: msg.result?.headersApplied, apiKeyPresent: !!auth?.apiKey, headerNames: Object.keys(auth?.headers || {}) }) + "\n");
        if (!msg.result?.headersApplied) return event(sid, ++seq, "turn.failed", { message: msg.result?.errorMessage || "runtime auth denied" });
        return runToolAndText(sid, true);
      }
      const waiter = pendingPerms.get(msg.id);
      if (waiter) {
        pendingPerms.delete(msg.id);
        waiter(msg.result?.decision || "deny");
      }
      return;
    }
    if (msg.method === undefined || msg.id === undefined) return;
    const p = msg.params || {};
    fs.appendFileSync(path.join(recDirEarly, "rpc.log"), `${msg.method} ${JSON.stringify(p).slice(0, 160)}\n`);
    switch (msg.method) {
      case "provider/updateAccountConfig":
      case "provider/refreshRegistry":
        return reply({ id: msg.id, result: { refreshed: true } });
      case "session/create":
        creates.set("last", p.workspace);
        return reply({ id: msg.id, result: { messages: [], session: { sessionId, workspace: p.workspace || null }, settings: {} } });
      case "session/resume":
        return reply({ id: msg.id, result: { messages: [] } });
      case "session/setMode":
      case "session/setModel":
      case "session/setThoughtLevel":
        return reply({ id: msg.id, result: {} });
      case "session/subscribe":
        return reply({ id: msg.id, result: { eventSeq: 0, events: [], sessionId: p.sessionId } });
      case "session/stop": {
        stopped.add(p.sessionId);
        const r = { id: msg.id, result: {} };
        reply(r);
        return event(p.sessionId, ++seq, "turn.completed", { response: "", tokenCount: 0, usage: {}, toolCallCount: 0, duration: 0, resultType: "cancelled" });
      }
      case "session/send": {
        turnRecord(p);
        reply({ id: msg.id, result: { accepted: true, sessionId: p.sessionId, stateRevision: ++seq } });
        return void runTurnEvents(p.sessionId);
      }
      default:
        return reply({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  });
} else {
function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const recDir = process.env.FAKE_ZCODE_RECORD;
if (!recDir) {
  process.stderr.write("FAKE_ZCODE_RECORD is required\n");
  process.exit(2);
}
fs.mkdirSync(recDir, { recursive: true });
const n = fs.readdirSync(recDir).filter((f) => /^turn-\d+\.json$/.test(f)).length + 1;
const attach = flag("--attach");
let attachText = null;
if (attach && fs.existsSync(attach)) attachText = fs.readFileSync(attach, "utf8");
fs.writeFileSync(
  path.join(recDir, `turn-${n}.json`),
  JSON.stringify({
    argv,
    env: { ZCODE_DATA_BASE_DIR: process.env.ZCODE_DATA_BASE_DIR || "", HOME: process.env.HOME || "" },
    pid: process.pid,
    attach,
    attachText,
  }),
);
if (process.env.FAKE_ZCODE_FAIL === "login") {
  process.stderr.write("project_token_login_failed\n");
  process.exit(1);
}
if (process.env.FAKE_ZCODE_FAIL === "model") {
  process.stderr.write("Select a model before sending a message\n");
  process.exit(1);
}
if (process.env.FAKE_ZCODE_LEAK) {
  process.stderr.write(process.env.FAKE_ZCODE_LEAK + "\n");
  process.exit(1);
}
const sleepMs = Number(process.env.FAKE_ZCODE_SLEEP_MS || 0);
if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
const sessionId = process.env.FAKE_ZCODE_SESSION_ID || "sess_fake_1";
const payload = {
  sessionId,
  traceId: "tr_fake",
  turnId: `turn_${n}`,
  response: process.env.FAKE_ZCODE_RESPONSE || "fake-response",
  usage: {
    inputTokens: Number(process.env.FAKE_ZCODE_INPUT || 11),
    outputTokens: Number(process.env.FAKE_ZCODE_OUTPUT || 7),
    cacheReadTokens: Number(process.env.FAKE_ZCODE_CACHE || 3),
  },
};
if (process.env.FAKE_ZCODE_QUOTA === "1") {
  payload.providerCode = 1005;
  payload.response = "ProviderBusinessError: exceed quota limit";
}
if (process.env.FAKE_ZCODE_PRETTY === "1") {
  process.stdout.write("ZCode Built-in skipped (not-due)\n" + JSON.stringify(payload, null, 2) + "\n");
} else {
  process.stdout.write(JSON.stringify(payload) + "\n");
}
}
