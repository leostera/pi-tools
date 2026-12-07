import { randomUUID } from "node:crypto";
import { mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { modelRefKey, type ModelRef } from "./config.ts";
import { isNodeError, isRecord, readJsonIfExists, readModelRef, readNonEmptyString } from "./internal.ts";

export const STATE_VERSION = 1;
const WINDOWS_RENAME_RETRY_MS = 1000;
const WINDOWS_RENAME_IMMEDIATE_RETRIES = 8;
const WINDOWS_RENAME_RETRY_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export interface FallbackStateEntry {
  source: ModelRef;
  fallback: ModelRef;
  status: number;
  until: string;
  createdAt: string;
  ruleName?: string;
  /**
   * True when the failing status was a capacity/throttling signal (see
   * `lib/transient.ts`) rather than an exhausted quota. Transient entries are
   * re-probed instead of pinning every new session to the fallback, and they
   * clear themselves once the source model answers again. Entries written by
   * earlier versions omit the flag and keep their original cooldown.
   */
  transient?: boolean;
  /**
   * True only when this cooldown came from the transient default: an explicit
   * rule `cooldownMs` or a `Retry-After`/`x-ratelimit-reset*` header is the
   * user's or the provider's stated intent and is never re-probed early.
   */
  probe?: boolean;
}

export interface FallbackState {
  version: 1;
  entries: FallbackStateEntry[];
}

export function emptyState(): FallbackState {
  return { version: STATE_VERSION, entries: [] };
}

export async function readState(path: string, now = new Date()): Promise<FallbackState> {
  const json = await readJsonIfExists(path);
  const state = json === undefined ? emptyState() : validateStateShape(json);
  return pruneExpiredState(state, now);
}

export async function writeState(path: string, state: FallbackState): Promise<void> {
  const next = validateStateShape(state);
  // Explicit replacement (notably reset) must also be able to repair a corrupt old file.
  await withStateLock(path, (target, checkLock) => publishState(target, next, checkLock));
}

/** Serialize the entire read/modify/publish transaction, including across Pi processes. */
export async function updateState(path: string, update: (current: FallbackState) => FallbackState): Promise<FallbackState> {
  return withStateLock(path, async (target, checkLock) => {
    const next = validateStateShape(update(await readState(target)));
    checkLock();
    await publishState(target, next, checkLock);
    return next;
  });
}

async function withStateLock<T>(path: string, operation: (target: string, checkLock: () => void) => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  // Aliases of the same agent directory must share a lock (the state file may not exist yet).
  const target = join(await realpath(dirname(path)), basename(path));
  let compromised: Error | undefined;
  const release = await lockfile.lock(target, {
    realpath: false,
    retries: { retries: 100, factor: 1, minTimeout: 20, maxTimeout: 20, randomize: false },
    onCompromised: (error) => { compromised = error; },
  });
  const checkLock = () => { if (compromised) throw compromised; };
  try {
    checkLock();
    return await operation(target, checkLock);
  } finally {
    await release();
  }
}

async function publishState(path: string, state: FallbackState, checkLock: () => void): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const file = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await file.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    // Readers see either the old complete document or the new one, never a partial write.
    checkLock();
    await replaceStateFile(temporary, path, checkLock);
  } finally {
    if (created) await rm(temporary, { force: true });
  }
}

async function replaceStateFile(source: string, target: string, checkLock: () => void): Promise<void> {
  // Windows can reject replacement while an unlocked reader briefly has the target open.
  const deadline = Date.now() + WINDOWS_RENAME_RETRY_MS;
  let retryDelayMs = 10;
  let immediateRetries = 0;
  for (;;) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !isNodeError(error) || !WINDOWS_RENAME_RETRY_CODES.has(error.code ?? "") || Date.now() >= deadline) throw error;
      // Windows timers fire on a shared ~15.6ms tick, so a timer-only backoff wakes in the same
      // instant as timer-driven readers and can collide on every attempt. Retry across a few
      // event-loop turns first so an attempt lands just after the reader closes the file.
      if (immediateRetries < WINDOWS_RENAME_IMMEDIATE_RETRIES) {
        immediateRetries++;
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else {
        immediateRetries = 0;
        await delay(retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs + 10, 100);
      }
      checkLock();
    }
  }
}

export function upsertStateEntry(state: FallbackState, entry: FallbackStateEntry): FallbackState {
  const sourceKey = modelRefKey(entry.source);
  return {
    version: STATE_VERSION,
    entries: [entry, ...state.entries.filter((item) => modelRefKey(item.source) !== sourceKey)],
  };
}

export function findActiveStateEntry(state: FallbackState, source: ModelRef, now = new Date()): FallbackStateEntry | undefined {
  const sourceKey = modelRefKey(source);
  return state.entries.find((entry) => modelRefKey(entry.source) === sourceKey && Date.parse(entry.until) > now.getTime());
}

/**
 * Old transient entries must not keep preselecting the fallback forever: once
 * `recoveryProbeMs` has passed, the session tries the source model again and a
 * failure simply re-persists a fresh entry. Quota entries and legacy entries
 * without the flag keep their full cooldown.
 */
export function shouldProbeRecovery(entry: FallbackStateEntry, nowMs: number, recoveryProbeMs: number): boolean {
  if (entry.probe !== true || recoveryProbeMs <= 0) return false;
  const createdAt = Date.parse(entry.createdAt);
  if (Number.isNaN(createdAt)) return false;
  return nowMs - createdAt >= recoveryProbeMs;
}

export function removeStateEntry(state: FallbackState, source: ModelRef): FallbackState {
  const sourceKey = modelRefKey(source);
  return {
    version: STATE_VERSION,
    entries: state.entries.filter((entry) => modelRefKey(entry.source) !== sourceKey),
  };
}

export function pruneExpiredState(state: FallbackState, now = new Date()): FallbackState {
  const nowMs = now.getTime();
  return {
    version: STATE_VERSION,
    entries: state.entries.filter((entry) => Date.parse(entry.until) > nowMs),
  };
}

export function validateStateShape(value: unknown): FallbackState {
  if (!isRecord(value)) throw new Error("State must be an object.");
  if (value.version !== STATE_VERSION) throw new Error(`Unsupported state version: ${String(value.version)}.`);
  if (!Array.isArray(value.entries)) throw new Error("entries must be an array.");
  return {
    version: STATE_VERSION,
    entries: value.entries.map((entry, index) => validateEntry(entry, index)),
  };
}

function validateEntry(value: unknown, index: number): FallbackStateEntry {
  if (!isRecord(value)) throw new Error(`entries[${index}] must be an object.`);
  const until = readNonEmptyString(value.until, `entries[${index}].until`);
  const createdAt = readNonEmptyString(value.createdAt, `entries[${index}].createdAt`);
  if (Number.isNaN(Date.parse(until))) throw new Error(`entries[${index}].until must be an ISO date.`);
  if (Number.isNaN(Date.parse(createdAt))) throw new Error(`entries[${index}].createdAt must be an ISO date.`);
  const status = value.status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) throw new Error(`entries[${index}].status must be an HTTP status code.`);
  const entry: FallbackStateEntry = {
    source: readModelRef(value.source, `entries[${index}].source`),
    fallback: readModelRef(value.fallback, `entries[${index}].fallback`),
    status,
    until,
    createdAt,
  };
  if (typeof value.ruleName === "string" && value.ruleName.trim() !== "") entry.ruleName = value.ruleName.trim();
  if (typeof value.transient === "boolean") entry.transient = value.transient;
  if (typeof value.probe === "boolean") entry.probe = value.probe;
  return entry;
}
