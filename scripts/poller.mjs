#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_IDS, isBot, validProject, validZone } from "../src/rules.mjs";
import { retryDelayMs } from "./retry-after.mjs";
import {
  canRetryCodex, pollBoard, pollStateFile, prepareCursorWake, prepareWake, validateConfig, webhook,
} from "./wake.mjs";

export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS = 30_000;
const MINUTE = 60_000;
export const CODEX_BUSY_STALE_MS = 30 * MINUTE;
export const CURSOR_BUSY_STALE_MS = 30 * MINUTE;
export const CODEX_ACTIVE_ALERT_MS = 60 * MINUTE;
export const BUDGET_HOLD_ALERT_MS = 15 * MINUTE;
const RECEIPT_WAIT = 5 * MINUTE;
const SLOW_RETRY = 15 * MINUTE;
const MAX_PER_HOUR = 20;
// A refused wake costs nothing, but each try starts the CLI. So there are about as many as wakes allowed.
export const CODEX_ACTIVE_RETRY = 60 * MINUTE / MAX_PER_HOUR;
const MAX_POLL_FAILURES = 5;
// EX_CONFIG: fatal configuration problems exit with 78 so systemd (RestartPreventExitStatus=78)
// does not restart-loop until the configuration is fixed.
export const EXIT_CONFIG = 78;
const configCodes = new Set([
  "invalid_board_url", "missing_poller_token", "invalid_poller_token", "invalid_trust_zone",
  "invalid_cursor_wake_mode", "missing_cursor_api_key", "invalid_cursor_api_key", "invalid_cursor_api_url",
  "invalid_options", "zone_mismatch",
]);
const exitStatus = error => configCodes.has(error?.message) ? EXIT_CONFIG : 1;
const agentIds = new Set(AGENT_IDS);
const validSeatName = name => typeof name === "string" && /^[a-z0-9]+$/.test(name)
  && !["any", "all", "operator", "admin"].includes(name);
// Only these routes have a delivery method in wake.mjs, and bots, each with its own address. Adding a board seat alone
// can't give it one.
const harnesses = new Map([["claude1", "claude"], ["claude2", "claude"], ["codex", "codex"], ["cursor", "cursor"], ["cos", "cos"]]);
const codes = new Set([
  ...configCodes, "lock_unavailable", "invalid_state", "unsafe_endpoint",
  "board_read_failed", "board_unreachable", "board_poll_failed", "invalid_response", "invalid_wake",
  "wake_failed", "webhook_failed", "poll_failure_limit",
  "cursor_id_mismatch", "cursor_auth_blocked", "cursor_pin_terminal", "session_id_changed",
  "wake_budget_held", "wake_spaced", "poller_inactive", "codex_login_rejected", "unknown_seat", "unknown_harness", "unknown_error",
]);

// Never serialize a caught exception, URL, CLI transcript or response body.
function failure(error, fallback = "unknown_error") {
  const code = codes.has(error?.message) ? error.message : fallback;
  return { code, status: error?.status, project_id: error?.project_id };
}

export function logEvent(event, agent, attempt, { code, status, project_id } = {}) {
  const skippedSeat = event === "wake_skipped" && code === "unknown_seat" && validSeatName(agent);
  console.log(JSON.stringify({
    time: new Date().toISOString(), event, agent: agentIds.has(agent) || isBot(agent) || skippedSeat ? agent : undefined,
    attempt: Number.isSafeInteger(attempt) ? attempt : undefined,
    code: code && (codes.has(code) ? code : "unknown_error"),
    status: Number.isInteger(status) && status >= 100 && status < 600 ? status : undefined,
    project_id: validProject(project_id) ? project_id : undefined,
  }));
}

function loadState(file, { readOnly = false } = {}) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  try {
    const state = JSON.parse(text);
    if (state && typeof state === "object" && !Array.isArray(state)) return state;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (readOnly) throw new Error("invalid_state");
  renameSync(file, file + ".corrupt." + Date.now());
  logEvent("state_recovered", undefined, undefined, { code: "invalid_state" });
  return {};
}

export function openState(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file + ".lock", "a", 0o600);
  try {
    // Linux flock applies to the open file description shared with this process.
    // Crashes automatically release it. Do not unlink the locked inode.
    const lock = spawnSync("flock", ["--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd], env: { PATH: process.env.PATH },
    });
    if (lock.status !== 0) throw new Error("lock_unavailable");
    const state = loadState(file);
    return {
      state, close: () => closeSync(fd),
      save() {
        writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600, flush: true });
        renameSync(file + ".tmp", file);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// Escalations to CoS are dispatched apart from CoS's own targeted wakes, so a
// coalesced targeted webhook never marks an escalation as delivered.
const pair = t => `${t.project_id}:${t.agent_id}` + (t.kind === "escalation" ? ":escalation" : "");
// Targeted work is keyed per project and agent, so newer directed posts cannot
// reset a spent delivery-failure budget. Offers and escalations include the
// rotation so a fresh rotation of the same post is delivered again.
const key = t => t.kind === "targeted" ? `${pair(t)}:targeted`
  : `${pair(t)}:${t.max_post_seq}` + (t.rotation === undefined ? "" : ":"+t.rotation);
const isWakeKey = id => id !== "rates" && id !== "terminalPins";

function pendingEntry(target, time) {
  return {
    session_id: target.session_id ?? null, attempts: 0, nextAt: time,
    ...(target.kind === "targeted" ? { covered_seq: target.max_post_seq } : {}),
  };
}

// Persist a conservative wait before calling a CLI. A crash during a Codex
// resume must leave the same delivery check as an ambiguous response.
function reserveAttempt(target, previous, started) {
  const attempts = (previous?.attempts ?? 0) + 1;
  const entry = {
    ...(previous ?? pendingEntry(target, started)), attempts,
    // While the same thread keeps refusing, an unclear try needs no check: if it's still working, it refuses the
    // next one, too. After news from Codex, the count is 0 and the normal check applies again.
    check: target.agent_id === "codex" && !previous?.deferCount,
    nextAt: started + (attempts >= MAX_ATTEMPTS ? SLOW_RETRY : RECEIPT_WAIT),
    alertAt: attempts === MAX_ATTEMPTS && !previous?.alerted ? started + RECEIPT_WAIT : undefined,
  };
  delete entry.heldSince;
  delete entry.holdAlerted;
  return entry;
}

function deferWake(target, entry, { outcome, retryAfter }, finished) {
  // Release the crash-safe reservation, including any third-attempt deadline.
  entry.attempts--;
  delete entry.alertAt;
  // News from Codex resets the count, and the hour until the alarm starts with the next refusal.
  if (!entry.deferCount) entry.deferredSince = finished;
  entry.deferCount ??= 0;
  let delay = outcome === "busy" ? BACKOFF_MS : retryDelayMs(retryAfter, entry.deferCount, finished);
  if (target.agent_id === "codex") {
    // Codex often reports idle just before it ends. So try again soon at first, then less often.
    delay = Math.min(BACKOFF_MS * 2 ** entry.deferCount, CODEX_ACTIVE_RETRY);
    entry.check = false; // A refusal is clear. Nothing was delivered.
    entry.heartbeat = target.updated_at;
  }
  entry.deferCount++;
  entry.nextAt = finished + delay;
}

function recordOutcome(target, entry, outcome, finished, attempted) {
  if (!attempted && (outcome !== "sent" || target.kind === "escalation")) return;
  if (outcome !== "uncertain" || !entry.deferCount) {
    delete entry.deferredSince;
    delete entry.deferCount;
    delete entry.deferAlerted;
    delete entry.heartbeat;
  }
  delete entry.terminalPin;
  entry.check = outcome === "uncertain" && entry.check;
  entry.done = outcome === "sent" && target.kind !== "targeted";
  entry.failedAt = outcome === "failed" ? finished : undefined;
  if (entry.done) delete entry.alertAt;
  if (!attempted) {
    // A wake for other work also covers this post. Keep any pending escalation.
    delete entry.heldSince;
    delete entry.holdAlerted;
    entry.nextAt = Math.max(entry.nextAt, finished + RECEIPT_WAIT);
  } else if (entry.attempts >= MAX_ATTEMPTS) {
    entry.nextAt = finished + SLOW_RETRY;
    if (entry.alertAt !== undefined) {
      entry.alertAt = outcome === "failed" ? finished : finished + RECEIPT_WAIT;
    }
  } else {
    const wait = outcome === "failed" ? BACKOFF_MS * 2 ** (entry.attempts - 1) : RECEIPT_WAIT;
    entry.nextAt = finished + wait;
  }
}

// Keep every tuple. A lower-numbered offer may reappear after a release.
export function pendingWakes({ targeted, open_grab_offers, escalations, failed_projects = [] }) {
  if (![targeted, open_grab_offers, escalations, failed_projects].every(Array.isArray)
    || !failed_projects.every(validProject)) throw new Error("invalid_response");
  const grouped = new Map();
  const active = new Map();
  const unsupported = new Map();
  const skipped = new Set();
  for (const target of [...targeted, ...open_grab_offers, ...escalations]) {
    const { project_id, agent_id, max_post_seq, kind, harness } = target ?? {};
    if (!validSeatName(agent_id)
      || (harness !== undefined && (typeof harness !== "string" || !harness.trim()))
      || !validProject(project_id)
      || !Number.isSafeInteger(max_post_seq) || max_post_seq < 1
      || (target.last_read_seq !== undefined && (!Number.isSafeInteger(target.last_read_seq) || target.last_read_seq < 0))
      || !["targeted", "open_grab_offer", "escalation"].includes(kind)) {
      throw new Error("invalid_wake");
    }
    // Old feeds can omit the harness. Never send a new one to an old CLI based just on the seat name.
    const expected = harnesses.get(agent_id) ?? (isBot(agent_id) ? "bot" : undefined);
    if (!expected || (harness !== undefined && harness !== expected)) {
      skipped.add(key(target));
      const id = `${project_id}:${agent_id}:unsupported`;
      if (!unsupported.has(id) || unsupported.get(id).target.max_post_seq < max_post_seq) {
        unsupported.set(id, { target, code: expected ? "unknown_harness" : "unknown_seat" });
      }
      continue;
    }
    if (active.has(key(target))) continue;
    active.set(key(target), target);
    if (!grouped.has(pair(target))) grouped.set(pair(target), []);
    grouped.get(pair(target)).push(target);
  }
  const groups = [...grouped.values()];
  for (const group of groups) group.sort((a, b) => b.max_post_seq - a.max_post_seq);
  return { active, groups, failed: new Set(failed_projects), unsupported, skipped };
}

export function createPoller({
  env, state = {}, save = () => {}, dryRun = false, now = Date.now,
  log = logEvent, run, fetchImpl,
}) {
  validateConfig(env);
  const options = { env, run, fetchImpl };
  const inFlight = new Set();
  const authBlocks = new Map();
  if (dryRun) state = structuredClone(state);
  let active;
  let reading = false;
  let backoff;

  // Only board reads pause polling. A webhook 429 is a delivery failure.
  function waitOnLimit(error) {
    if (error?.status !== 429) throw error;
    const time = now();
    const count = backoff?.count ?? 0;
    const until = time + retryDelayMs(error.retryAfter, count, time);
    if (!backoff) log("poll_rate_limited");
    backoff = { count: count + 1, until: Math.max(until, backoff?.until ?? 0) };
  }

  function prune({ active, failed, unsupported, skipped }) {
    let changed = false;
    const warnings = new Map();
    for (const id of Object.keys(state)) {
      // A partial poll says nothing about receipts on the missing boards.
      if (!isWakeKey(id) || failed.has(id.split(":")[0])) continue;
      // Skipping a wake says nothing about its receipt. Keep the old attempt budget as well.
      if (unsupported.has(id) || (skipped.has(id) && !active.has(id))) continue;
      const target = active.get(id);
      // State written before covered_seq existed: if the recipient has read anything,
      // the unavailable tuple's covered posts may already be acknowledged, so reset it;
      // otherwise adopt the current max_post_seq so later receipts can reset it.
      if (target?.kind === "targeted" && state[id] && !Number.isSafeInteger(state[id].covered_seq)
        && Number.isSafeInteger(target.last_read_seq)) {
        if (target.last_read_seq > 0) {
          delete state[id];
          changed = true;
          continue;
        }
        state[id].covered_seq = target.max_post_seq;
        changed = true;
      }
      const acknowledged = target?.kind === "targeted"
        && Number.isSafeInteger(target.last_read_seq)
        && Number.isSafeInteger(state[id]?.covered_seq)
        && target.last_read_seq >= state[id].covered_seq;
      if (!target || acknowledged) {
        delete state[id];
        changed = true;
        continue;
      }
      const entry = state[id];
      // Older unavailable/exhausted offers with no deadline had already alerted.
      if (target.kind === "open_grab_offer" && !entry.done && !entry.alerted
        && entry.alertAt === undefined && entry.heldSince === undefined && entry.deferredSince === undefined
        && !entry.cursorMismatch && (entry.attempts === 0 || entry.attempts >= MAX_ATTEMPTS)) {
        entry.alerted = true;
        changed = true;
      }
      const session = target.session_id ?? null;
      if (target.agent_id === "codex" && entry.deferredSince != null
        && (entry.session_id !== session || entry.heartbeat !== target.updated_at)) {
        // Any news from Codex ends the wait. Compare its own times, because the clocks can differ.
        entry.deferredSince = entry.nextAt = now();
        entry.deferCount = 0;
        entry.heartbeat = target.updated_at;
        delete entry.deferAlerted;
        changed = true;
      }
      if (entry.session_id !== session) {
        // A session is a destination, not proof of delivery. Keep the tuple's
        // deadlines and spend, even when a heartbeat changes the destination.
        if (entry.session_id != null && !entry.done && ["claude1", "claude2", "codex"].includes(target.agent_id)) {
          warnings.set(pair(target), { target, code: "session_id_changed" });
        }
        if (target.agent_id === "codex") entry.check = false; // The ambiguous resume belonged to the old thread.
        entry.session_id = session;
        delete entry.cursorMismatch;
        changed = true;
      }
    }
    for (const [id, warning] of unsupported) {
      if (state[id]) continue;
      // Like other one-shot alerts, record it before sending. Prune it when the seat clears.
      state[id] = { code: warning.code };
      changed = true;
      warnings.set(id, warning);
    }
    if (changed && !dryRun) save();
    return dryRun ? [] : [...warnings.values()];
  }

  async function notify(target, kind, attempts, code) {
    const { agent_id, project_id } = target;
    try {
      const result = await webhook({ ...target, kind, code }, options);
      if (result !== "sent") log("alert_unavailable", agent_id, attempts, { project_id });
    } catch (error) {
      log("alert_failed", agent_id, attempts, { ...failure(error, "webhook_failed"), project_id });
    }
  }

  function warn({ target, code }) {
    const { agent_id, project_id } = target;
    if (code !== "session_id_changed") {
      log("wake_skipped", agent_id, undefined, { code, project_id });
      return notify(target, "undeliverable", undefined, code);
    }
    const { attempts } = state[key(target)];
    log("session_id_changed", agent_id, attempts, { code: "session_id_changed", project_id });
    return notify(target, "session_id_changed", attempts);
  }

  const holdExpired = entry => entry.heldSince != null && !entry.holdAlerted
    && now() - entry.heldSince >= BUDGET_HOLD_ALERT_MS;
  // For Codex, only right after a refusal. When a try is due, its result comes first.
  const deferralExpired = (target, entry) => entry.deferredSince != null && !entry.deferAlerted
    && (target.agent_id === "codex" ? entry.nextAt > now() && now() - entry.deferredSince >= CODEX_ACTIVE_ALERT_MS
      : now() - entry.deferredSince >= CURSOR_BUSY_STALE_MS);
  function alertDue(target) {
    const entry = state[key(target)];
    return entry && !entry.done
      && (entry.alertAt <= now() || holdExpired(entry) || deferralExpired(target, entry));
  }

  async function alert(target) {
    if (!alertDue(target)) return;
    const entry = state[key(target)];
    // A previous failure alert must not mask a later prolonged hold or deferral.
    // Persist each one-shot decision before contacting CoS, even across restarts.
    const held = holdExpired(entry);
    if (held) entry.holdAlerted = true;
    if (deferralExpired(target, entry)) entry.deferAlerted = true;
    delete entry.alertAt;
    entry.alerted = true;
    save();
    const { agent_id, project_id } = target;
    log("gave_up", agent_id, entry.attempts, { project_id });
    if (target.kind === "escalation" && !held) return;
    await notify(target, "undeliverable", entry.attempts, entry.code);
  }

  async function rejectMismatch(group, pin) {
    const pending = group.filter(t => !state[key(t)]?.done);
    if (!pending.length) return;
    const alerted = pending.some(t => state[key(t)]?.cursorMismatch?.toLowerCase() === pin);
    let changed = false;
    for (const t of pending) {
      const entry = state[key(t)] ??= pendingEntry(t, now());
      if (entry.cursorMismatch?.toLowerCase() === pin) continue;
      entry.cursorMismatch = pin;
      changed = true;
    }
    if (changed) save();
    if (alerted) return;
    const target = pending[0];
    const { attempts } = state[key(target)];
    log("cursor_id_mismatch", "cursor", attempts, { code: "cursor_id_mismatch", project_id: target.project_id });
    await notify(target, "undeliverable", attempts);
  }

  function cursorStopCode(project_id, pin) {
    const pinKey = `${project_id}:${pin}`;
    let pruned = false;
    for (const key of Object.keys(state.terminalPins ?? {})) {
      if (key.startsWith(`${project_id}:`) && key !== pinKey) {
        delete state.terminalPins[key];
        pruned = true;
      }
    }
    if (pruned) save();
    if (authBlocks.get(project_id) === pin) return "cursor_auth_blocked";
    authBlocks.delete(project_id);
    if (state.terminalPins?.[pinKey]) return "cursor_pin_terminal";
  }

  function selectWake(group, cursor) {
    // A fresh offer for the same agent must respect the API's Retry-After
    // even though it has no retry entry of its own yet.
    if (cursor?.send && group.some(t => {
      const entry = state[key(t)];
      return entry?.deferredSince != null && entry.nextAt > now();
    })) return;
    const due = group.filter(t => {
      const entry = state[key(t)];
      return !entry || (!entry.done && entry.nextAt <= now());
    });
    // Undeliverable offers are checked even while a failed attempt's backoff is
    // still running, because that backoff can outlast the 90s offer window.
    const unalertedOffers = dryRun ? [] : group.filter(t => {
      const entry = state[key(t)];
      return t.kind === "open_grab_offer" && entry && !entry.done && !entry.alerted;
    });
    if (!due.length && !unalertedOffers.length) return;
    // A fresh tuple can prompt a read even if a previous resume was ambiguous.
    const target = due.find(t => !state[key(t)]?.check) ?? due[0] ?? unalertedOffers[0];
    const previous = state[key(target)];
    const attempt = (previous?.attempts ?? 0) + 1;
    return { target, previous, attempt, due };
  }

  function deferBusyCodex({ target, previous, attempt }) {
    const busy = target.agent_id === "codex"
      && target.status === "busy"
      && Number.isSafeInteger(target.updated_at)
      && (now() - target.updated_at) > -60_000
      && (now() - target.updated_at) < CODEX_BUSY_STALE_MS;
    if (!busy || !prepareWake(target, options)) return false;

    // Codex Cloud turns fail on resume while already running. Defer cleanly without
    // burning a retry attempt until codex heartbeats idle or the stale-busy limit passes.
    // If a previous resume was ambiguous, still schedule one undeliverable alert so
    // continuously refreshed busy heartbeats cannot suppress the alert indefinitely.
    if (!dryRun && previous?.check && !previous.alerted && previous.alertAt === undefined) {
      previous.alertAt = now() + CODEX_BUSY_STALE_MS;
      save();
    }
    log("deferred_busy", target.agent_id, attempt, { project_id: target.project_id });
    return true;
  }

  function prepareDelivery(group, cursor) {
    const wake = selectWake(group, cursor);
    if (!wake) return;
    const { target, attempt, due } = wake;
    if (!due.length) {
      // Nothing is due yet. Only act if the agent cannot be woken at all.
      if (cursor ? cursor.send : prepareWake(target, options)) return;
    } else if (deferBusyCodex(wake)) {
      return;
    } else if (dryRun) {
      log("would_wake", target.agent_id, attempt, { project_id: target.project_id });
      return;
    }
    const wakeTarget = target.kind === "escalation"
      ? {
          ...target,
          max_post_seq: Math.max(...due.map(t => t.max_post_seq)),
          escalations: due
            .map(t => ({ post_id: t.post_id ?? t.max_post_seq, ...(t.rotation === undefined ? {} : { rotation: t.rotation }) }))
            .sort((a, b) => a.post_id - b.post_id),
        }
      : target;
    const send = cursor ? cursor.send : prepareWake(wakeTarget, options);
    return { ...wake, send, cursor };
  }

  function markUnavailable(group, { target, attempt, due }) {
    const { agent_id: agent, project_id } = target;
    // Nothing can be sent (no usable session or missing host config). Spend no
    // attempt, initialize each missing tuple independently to preserve existing
    // deadlines, and alert immediately on unavailable offers before their 90s window ends.
    let changed = false;
    for (const t of due) {
      const entry = state[key(t)] ??= pendingEntry(t, now());
      if (entry.alerted || entry.alertAt !== undefined) continue;
      entry.alertAt = t.kind === "open_grab_offer" ? now() : now() + RECEIPT_WAIT;
      changed = true;
    }
    // Offer alert delivery is tracked by `alerted`, not by entry existence, so a
    // previously attempted offer that becomes unavailable still alerts once.
    for (const t of group) {
      const entry = state[key(t)];
      if (t.kind !== "open_grab_offer" || !entry || entry.done || entry.alerted) continue;
      entry.alertAt = now();
      changed = true;
    }
    if (changed) {
      save();
      log("unavailable", agent, attempt, { project_id });
    }
  }

  function checkBudget({ target, previous, due, attempt }) {
    const { agent_id: agent, project_id } = target;
    // A confirmed failure may retry at 30s. New work must wait a minute.
    // All attempts, including failed retries, count toward the hourly cap.
    const budget = pair(target);
    const recent = (state.rates?.[budget] ?? []).filter(time => time > now() - 60 * MINUTE);
    const last = recent.at(-1);
    const capped = recent.length >= MAX_PER_HOUR;
    if (capped || (last > now() - MINUTE && previous?.failedAt !== last)) {
      if (capped) {
        for (const t of due) {
          const entry = state[key(t)] ??= pendingEntry(t, now());
          entry.heldSince ??= now();
        }
        save();
      }
      log("rate_limited", agent, attempt, { code: capped ? "wake_budget_held" : "wake_spaced", project_id });
      return;
    }
    return { budget, recent };
  }

  function withholdRetry({ target, previous, attempt }) {
    previous.nextAt = now() + MINUTE;
    // A seat that stays offline or stale-busy withholds the retry indefinitely.
    // Schedule one undeliverable alert so CoS learns about it.
    if (!previous.alerted && previous.alertAt === undefined) {
      previous.alertAt = now() + CODEX_BUSY_STALE_MS;
    }
    save();
    log("retry_withheld", target.agent_id, attempt, { project_id: target.project_id });
  }

  function reserveDelivery(group, delivery, { budget, recent }) {
    const { due } = delivery;
    // Reserve the attempt on every due tuple before starting the command.
    const started = now();
    (state.rates ??= {})[budget] = [...recent, started];
    for (const t of due) state[key(t)] = reserveAttempt(t, state[key(t)], started);
    save();
    const attempted = new Set(due);
    const entries = group.map(t => [t, state[key(t)]]);
    return { delivery, budget, recent, attempted, entries };
  }

  function finishDelivery(reservation, { outcome, detail, result }) {
    const { delivery, budget, recent, attempted, entries } = reservation;
    const { target, attempt, cursor } = delivery;
    const { agent_id: agent, project_id } = target;
    const finished = now();
    // An ordinary failure, but the alert names the reason.
    const code = outcome === "login_rejected" ? "codex_login_rejected" : undefined;
    if (code) [outcome, detail] = ["failed", { code }];
    const deferred = outcome === "busy" || outcome === "rate_limited";
    if (deferred) state.rates[budget] = recent;
    else state.rates[budget][recent.length] = finished;
    if (result?.deadPin) (state.terminalPins ??= {})[`${project_id}:${cursor.pin}`] = true;
    if (result?.authFailed) authBlocks.set(project_id, cursor.pin);
    for (const [t, entry] of entries) {
      if (state[key(t)] !== entry) continue;
      if (attempted.has(t)) entry.code = code;
      if (deferred) {
        if (attempted.has(t)) deferWake(t, entry, result ?? { outcome }, finished);
        continue;
      }
      recordOutcome(t, entry, outcome, finished, attempted.has(t));
      if ((result?.deadPin || result?.authFailed) && attempted.has(t)) {
        entry.nextAt = finished;
        // One immediate alert covers the entire failed request.
        entry.alertAt = t === target ? finished : undefined;
      }
    }
    save();
    if (outcome === "failed") detail = { code: "wake_failed", ...detail };
    log(outcome, agent, attempt, { ...detail, project_id });
  }

  // Check each deadline only when reached. An earlier alert can yield to another tick.
  function* pendingAlerts(group, { clearMismatch = false } = {}) {
    if (dryRun) return;
    for (const t of group) {
      if (clearMismatch && state[key(t)]?.cursorMismatch) {
        delete state[key(t)].cursorMismatch;
        save();
      }
      if (alertDue(t)) yield t;
    }
  }

  // Keep the await points here so synchronous decisions never yield to a newer poll.
  async function dispatch(group) {
    const { agent_id: agent, project_id } = group[0];
    if (inFlight.has(agent)) return;
    // A newer poll may retire work or replace a session during an HTTP check.
    const current = () => group.every(t =>
      active.has(key(t)) && active.get(key(t)).session_id === t.session_id);
    inFlight.add(agent);
    try {
      const cursor = !dryRun && agent === "cursor" && env.CURSOR_WAKE_MODE === "direct"
        ? prepareCursorWake(group, options) : null;
      const stopCode = cursor?.pin && cursorStopCode(project_id, cursor.pin);
      if (cursor?.mismatch && !stopCode) return rejectMismatch(group, cursor.pin);
      for (const t of pendingAlerts(group, { clearMismatch: true })) {
        await alert(t);
        if (!current()) return;
      }
      // Honor pending alerts above without spending a fresh tuple on a blocked pin.
      if (stopCode) {
        log("wake_skipped", agent, undefined, { code: stopCode, project_id });
        return;
      }

      const delivery = prepareDelivery(group, cursor);
      if (!delivery) return;
      const { target, previous, due, send } = delivery;
      if (!send) {
        markUnavailable(group, delivery);
        for (const t of pendingAlerts(group)) {
          await alert(t);
          if (!current()) return;
        }
        return;
      }

      const allowance = checkBudget(delivery);
      if (!allowance) return;
      if (previous?.check) {
        if (backoff && now() < backoff.until) return;
        const retry = await canRetryCodex(target, options).catch(waitOnLimit);
        if (retry === undefined || !current() || state[key(target)] !== previous) return;
        if (!retry) return withholdRetry(delivery);
      }

      const reservation = reserveDelivery(group, delivery, allowance);
      let outcome, detail, result;
      try {
        const response = await send();
        if (cursor) {
          result = response;
          outcome = result.outcome;
          detail = { status: result.status };
        } else {
          outcome = response;
        }
      } catch (error) {
        outcome = "failed";
        detail = failure(error, "wake_failed");
      }
      finishDelivery(reservation, { outcome, detail, result });
      for (const t of due) await alert(t);
    } finally {
      inFlight.delete(agent);
    }
  }

  async function tick() {
    if (reading || (backoff && now() < backoff.until)) return false;
    const previousBackoff = backoff;
    let pending, warnings;
    reading = true;
    try {
      const data = await pollBoard(options).catch(waitOnLimit);
      if (!data) return false;
      pending = pendingWakes(data);
      for (const project_id of pending.failed) {
        log("poll_failed", undefined, undefined, { project_id, code: "board_poll_failed" });
      }
      if (pending.failed.size && data.polled_projects === 0) throw new Error("board_poll_failed");
      active = pending.active;
      warnings = prune(pending);
    } finally {
      reading = false;
    }
    // Notification failures and latency must never gate a changed CLI session.
    const results = await Promise.allSettled([...warnings.map(warn), ...pending.groups.map(dispatch)]);
    const rejected = results.find(r => r.status === "rejected");
    if (rejected) throw rejected.reason;
    // A slow wake must not clear a newer wait, including one from /agents.
    if (backoff !== previousBackoff) return false;
    backoff = undefined;
    return true;
  }

  return { tick };
}

async function main(argv, env) {
  const health = argv.includes("--health");
  validateConfig(env, { health });
  const interval = Number(env.POLL_INTERVAL_SECONDS ?? 15);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 86400
    || argv.some(arg => !["--once", "--dry-run", "--health"].includes(arg))) throw new Error("invalid_options");
  const file = pollStateFile(env);
  if (health) {
    const data = await pollBoard({ env }).catch(error => {
      if (error?.status !== 429) throw error;
    });
    // Read the atomically replaced snapshot without taking the poller's lock.
    const state = loadState(file, { readOnly: true });
    if (data) { // A 429 confirms board liveness, but carries no feed to validate.
      const { failed } = pendingWakes(data);
      if (failed.size) throw Object.assign(new Error("board_poll_failed"), { project_id: [...failed][0] });
    }
    if (Object.keys(state).some(id => isWakeKey(id) && state[id]?.heldSince != null)) throw new Error("wake_budget_held");
    return;
  }
  const store = openState(file);
  const { tick } = createPoller({ env, ...store, dryRun: argv.includes("--dry-run") });
  if (argv.includes("--once")) {
    try {
      if (!await tick()) process.exitCode = 1;
    } finally {
      store.close();
    }
    return;
  }
  let failures = 0;
  async function cycle() {
    try {
      if (await tick()) failures = 0;
    } catch (error) {
      logEvent("poll_failed", undefined, undefined, failure(error));
      if (error?.message === "zone_mismatch" || ++failures >= MAX_POLL_FAILURES) {
        clearInterval(timer);
        process.exitCode = error?.message === "zone_mismatch" ? EXIT_CONFIG : 1;
        if (failures >= MAX_POLL_FAILURES) {
          logEvent("poller_failed", undefined, undefined, { code: "poll_failure_limit" });
        }
      }
    }
  }
  const timer = setInterval(cycle, interval * 1000);
  // Keep the lock until outstanding commands finish and the process exits.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => clearInterval(timer));
  await cycle();
}

// Only the timer writes this file. Never touch the running poller's attempt history.
async function healthAlarm(env, error) {
  if (!env.COS_WEBHOOK_URL || !env.COS_WEBHOOK_SECRET || env.HEALTH_ALERTS === "0"
    || !validZone(env.TRUST_ZONE)) return;
  const file = join(env.STATE_DIRECTORY, "health-alert.json");
  const code = error && failure(error).code;
  const held = code === "wake_budget_held";
  if ((!error || held) && !existsSync(file)) return;
  let state = loadState(file);
  const save = () => {
    writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
  };
  if (!codes.has(state.code) || state.code === "wake_budget_held" || !Number.isSafeInteger(state.since)) state = {};
  if (!error || held) {
    // A budget hold is neither a zone outage nor proof of recovery.
    if (!state.confirmed) return existsSync(file) && unlinkSync(file);
    delete state.inactiveSince;
    const recovered = !held && state.passing;
    state.passing = !held;
    if (!recovered) return save();
    await webhook({ kind: "poller_recovered", since: state.since, code: state.code }, { env });
    return unlinkSync(file);
  }
  if (!state.code) {
    state = { code, since: Date.now() };
    return save();
  }
  state.passing = false;
  // A stopped service takes priority after two consecutive inactive checks,
  // even if a board outage was already reported. Never downgrade mid-outage.
  if (code === "poller_inactive" && state.code !== code) {
    if (Number.isSafeInteger(state.inactiveSince)) state = { code, since: state.inactiveSince };
    else state.inactiveSince = Date.now();
  } else {
    delete state.inactiveSince;
    if (!state.confirmed && state.code === "poller_inactive") state.code = code;
  }
  state.confirmed = true;
  save();
  if (state.sent) return;
  await webhook({ kind: "poller_down", since: state.since, code: state.code }, { env });
  state.sent = true;
  save();
}

async function run(argv, env) {
  if (!argv.includes("--health") || !env.POLLER_UNIT) return main(argv, env);
  let problem;
  try {
    // A healthy board still answers when the service that sends wakes has stopped.
    const unit = spawnSync("systemctl", ["is-active", "--quiet", "--", env.POLLER_UNIT], {
      timeout: 5000, stdio: "ignore", env: { PATH: env.PATH },
    });
    if (unit.status !== 0) throw new Error("poller_inactive");
    await main(argv, env);
  } catch (error) {
    problem = error;
  }
  try {
    await healthAlarm(env, problem);
  } catch (error) {
    logEvent("health_alert_failed", undefined, undefined, failure(error));
  }
  if (problem) throw problem;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2), process.env).catch(error => {
    logEvent("poller_failed", undefined, undefined, failure(error));
    process.exitCode = exitStatus(error);
  });
}
