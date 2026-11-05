// Machine-wide Free admission. Short filesystem transactions coordinate separate ACP processes; no ZCode UI or credentials.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function freeFailure(message) {
  if (/unusual activity|security verification|captcha|provider(?:Error)?Code[\s"':=]*3007|请完成安全验证/i.test(message)) return "verification";
  if (/StartPlanBusy|model_rate_limited|rate.limit|concurrency limit|\b429\b|\b5\d\d\b|server_error|provider(?:Error)?Code[\s"':=]*30(?:08|09|10)/i.test(message)) return "busy";
  return "error";
}
export const freeRetryDelay = (retry, random = Math.random) => [30000, 60000, 120000][retry] * (1 + random() * 0.2);
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};

export class FreePool {
  constructor(dir, { now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pidAlive = alive, coldMs = 30000, cooldownMs = 30 * 60000, limit } = {}) {
    this.dir = dir;
    this.file = path.join(dir, "free-traffic.json");
    this.lock = this.file + ".lock";
    Object.assign(this, { now, sleep, pidAlive, coldMs, cooldownMs, limit });
  }
  async transaction(fn) {
    fs.mkdirSync(this.dir, { recursive: true });
    for (;;) {
      try { fs.mkdirSync(this.lock); break; } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try {
          const owner = Number(fs.readFileSync(path.join(this.lock, "pid"), "utf8"));
          if (!this.pidAlive(owner)) { fs.rmSync(this.lock, { recursive: true, force: true }); continue; }
        } catch (err) {
          if (err.code === "ENOENT") {
            try { if (this.now() - fs.statSync(this.lock).mtimeMs > 5000) fs.rmSync(this.lock, { recursive: true, force: true }); }
            catch (gone) { if (gone.code !== "ENOENT") throw gone; }
          }
        }
        await this.sleep(100);
      }
    }
    try {
      fs.writeFileSync(path.join(this.lock, "pid"), String(process.pid));
      let state;
      try { state = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
      state ||= { active: [], lastColdAt: null, blockedUntil: 0, needsProbe: false };
      state.active = state.active.filter((a) => this.pidAlive(a.pid));
      const result = fn(state);
      const tmp = this.file + `.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return result;
    } finally { fs.rmSync(this.lock, { recursive: true, force: true }); }
  }
  parallelLimit() {
    if (this.limit !== undefined) return this.limit;
    let config = {};
    try { config = JSON.parse(fs.readFileSync(path.join(this.dir, "config.json"), "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
    const value = Number(process.env.ZCODE_MAX_PARALLEL_FREE ?? config.max_parallel_free ?? 2);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 2;
  }
  async acquire({ cold, cancelled = () => false, waiting = () => {} }) {
    let lastReason;
    for (;;) {
      if (cancelled()) return null;
      const result = await this.transaction((s) => {
        const now = this.now(), limit = this.parallelLimit();
        let wait = 0, reason;
        if (s.blockedUntil > now) { wait = s.blockedUntil - now; reason = "verification"; }
        else if (s.needsProbe && s.active.length) { wait = 250; reason = "probe"; }
        else if (limit && s.active.length >= limit) { wait = 250; reason = "parallel"; }
        else if (cold && s.lastColdAt !== null && now - s.lastColdAt < this.coldMs) { wait = this.coldMs - (now - s.lastColdAt); reason = "cold-start"; }
        if (wait) return { wait, reason };
        const lease = { id: randomUUID(), pid: process.pid, probe: s.needsProbe, startedAt: now, concurrency: s.active.length + 1 };
        s.active.push(lease);
        if (cold) s.lastColdAt = now;
        return { lease };
      });
      if (result.lease) return result.lease;
      if (lastReason !== result.reason) { waiting(result.reason, result.wait); lastReason = result.reason; }
      await this.sleep(Math.min(result.wait, 250));
    }
  }
  async finish(lease, outcome) {
    return this.transaction((s) => {
      s.active = s.active.filter((a) => a.id !== lease.id);
      if (outcome === "verification") {
        const notify = s.blockedUntil <= this.now();
        s.blockedUntil = this.now() + this.cooldownMs;
        s.needsProbe = true;
        return { notify, blockedUntil: s.blockedUntil };
      }
      if (outcome === "ok" && lease.probe) { s.blockedUntil = 0; s.needsProbe = false; }
      if (outcome === "busy" && lease.probe) s.blockedUntil = this.now() + 30000;
      return {};
    });
  }
}
