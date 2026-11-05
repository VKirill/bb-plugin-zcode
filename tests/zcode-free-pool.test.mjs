import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FreePool, freeFailure, freeRetryDelay } from "../bin/zcode-free-pool.mjs";

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-free-pool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 100000;
  const clock = { now: () => time, sleep: async (ms) => { time += ms; }, ...options };
  return { dir, pool: new FreePool(dir, clock), clock, advance: (ms) => { time += ms; } };
}

test("Free limits are shared across instances, follow config max_parallel_free, and release on completion", async (t) => {
  const { dir, pool, clock } = setup(t);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ max_parallel_free: 2 }));
  const other = new FreePool(dir, clock);
  const a = await pool.acquire({ cold: false });
  const b = await other.acquire({ cold: false });
  assert.equal(a.concurrency, 1);
  assert.equal(b.concurrency, 2);
  let reason;
  const denied = await other.acquire({ cold: false, cancelled: () => !!reason, waiting: (r) => { reason = r; } });
  assert.equal(denied, null);
  assert.equal(reason, "parallel");
  await pool.finish(a, "ok");
  const c = await other.acquire({ cold: false });
  assert.equal(c.concurrency, 2);
  await other.finish(b, "ok");
  await other.finish(c, "ok");
});

test("new Free conversations are spaced by 30 seconds; continuations do not pay a cold-start delay", async (t) => {
  const { pool } = setup(t);
  const a = await pool.acquire({ cold: true });
  await pool.finish(a, "ok");
  const continuation = await pool.acquire({ cold: false });
  assert.equal(continuation.startedAt, a.startedAt);
  await pool.finish(continuation, "ok");
  const b = await pool.acquire({ cold: true });
  assert.equal(b.startedAt - a.startedAt, 30000);
});

test("verification persists for 30 minutes, admits one probe, then resumes only after its success", async (t) => {
  const { dir, pool, clock, advance } = setup(t);
  const a = await pool.acquire({ cold: false });
  const b = await pool.acquire({ cold: false });
  const first = await pool.finish(a, "verification");
  assert.equal(first.notify, true);
  assert.equal((await pool.finish(b, "verification")).notify, false);
  const restarted = new FreePool(dir, clock);
  let reason;
  assert.equal(await restarted.acquire({ cold: false, waiting: (r) => { reason = r; }, cancelled: () => !!reason }), null);
  assert.equal(reason, "verification");
  advance(30 * 60000);
  const probe = await restarted.acquire({ cold: false });
  assert.equal(probe.probe, true);
  reason = null;
  await pool.acquire({ cold: false, waiting: (r) => { reason = r; }, cancelled: () => !!reason });
  assert.equal(reason, "probe");
  await restarted.finish(probe, "ok");
  assert.equal((await pool.acquire({ cold: false })).probe, false);
});

test("a rejected probe renews the cooldown; a generic error never declares verification resolved", async (t) => {
  const { pool, advance } = setup(t);
  const a = await pool.acquire({ cold: false });
  await pool.finish(a, "verification");
  advance(30 * 60000);
  const probe = await pool.acquire({ cold: false });
  await pool.finish(probe, "error");
  const again = await pool.acquire({ cold: false });
  assert.equal(again.probe, true);
  const blocked = await pool.finish(again, "verification");
  assert.equal(blocked.blockedUntil, again.startedAt + 30 * 60000);
});

test("dead-process leases are reclaimed; a cancelled waiter starts no request", async (t) => {
  const { dir, pool } = setup(t, { pidAlive: (pid) => pid === process.pid, limit: 1 });
  fs.writeFileSync(pool.file, JSON.stringify({ active: [{ id: "dead", pid: -1 }], lastColdAt: null, blockedUntil: 0, needsProbe: false }));
  assert.equal((await pool.acquire({ cold: false })).concurrency, 1);
  assert.equal(await pool.acquire({ cold: false, cancelled: () => true }), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "free-traffic.json"))).active.length, 1);
});

test("verification is distinct from retryable busy/5xx; backoff is bounded to three delayed retries with jitter", () => {
  for (const error of ["request has been blocked due to unusual activity", "security verification", "captcha", 'providerCode: 3007', '{"providerErrorCode":"3007"}']) assert.equal(freeFailure(error), "verification");
  for (const error of ["StartPlanBusyAutoRetryExhaustedError", "model_rate_limited", "HTTP 503", "providerCode 3009"]) assert.equal(freeFailure(error), "busy");
  assert.equal(freeFailure("exceed quota limit 1005"), "error");
  assert.equal(freeFailure("missing credentials"), "error");
  assert.deepEqual([0, 1, 2].map((i) => freeRetryDelay(i, () => 0)), [30000, 60000, 120000]);
  assert.deepEqual([0, 1, 2].map((i) => freeRetryDelay(i, () => 0.5)), [33000, 66000, 132000]);
});

test("separate processes contend safely for the same two Free slots", { timeout: 10000 }, async (t) => {
  const { dir } = setup(t);
  const code = `import { FreePool } from ${JSON.stringify(new URL("../bin/zcode-free-pool.mjs", import.meta.url).href)};
    const pool = new FreePool(process.argv[1], {limit:2});
    for (let i=0;i<8;i++) {
      const lease=await pool.acquire({cold:false});
      console.log(lease.concurrency);
      await new Promise(r=>setTimeout(r,5));
      await pool.finish(lease,"ok");
    }`;
  const runs = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, dir])));
  const counts = runs.flatMap((r) => r.stdout.trim().split("\n").map(Number));
  assert.equal(counts.length, 32);
  assert.ok(counts.every((n) => n === 1 || n === 2));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "free-traffic.json"))).active, []);
});
