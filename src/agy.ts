import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderStatus, UsageLimits, UsageWindow } from "./protocol.js";

interface AgyBucket {
  id?: string;
  name?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface AgyGroup {
  name?: string;
  buckets?: AgyBucket[];
}

interface AgyUsagePayload {
  status?: string;
  error?: string;
  command?: {
    name?: string;
    data?: {
      groups?: AgyGroup[];
      buckets?: AgyBucket[];
    };
  };
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_REFRESH_MS = 180_000;
const MAX_BACKOFF_MS = 900_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 2_000;

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locates the `agy` CLI (env override, PATH, then standard install locations). */
export function findAgyCli(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.AGY_BIN?.trim();
  if (override) return isExecutable(override) ? override : undefined;

  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, "agy")),
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

const isGeminiBucket = (bucket: AgyBucket, groupName?: string): boolean => {
  const id = (bucket.id ?? "").toLowerCase();
  if (id.startsWith("3p-")) return false;
  if (id.startsWith("gemini-")) return true;
  return typeof groupName === "string" && /gemini/i.test(groupName);
};

const isGeminiWindow = (window: UsageWindow): boolean => {
  const id = window.id.toLowerCase();
  if (id.startsWith("3p-")) return false;
  return id.startsWith("gemini-") || /\bgemini\b/i.test(window.label);
};

const windowOrder = (window: UsageWindow): number => {
  if (window.windowDurationMins !== undefined) return window.windowDurationMins;
  if (window.kind === "session") return 300;
  if (window.kind === "weekly") return 10_080;
  if (window.kind === "monthly") return 43_200;
  return Number.MAX_SAFE_INTEGER;
};

function bucketToWindow(bucket: AgyBucket): UsageWindow | undefined {
  if (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) return undefined;
  const clamped = Math.min(1, Math.max(0, bucket.remaining_fraction));
  const usedPercent = (1 - clamped) * 100;
  const id = bucket.id || bucket.window || "gemini";
  const is5h = bucket.window === "5h" || id.endsWith("-5h");
  const isWeekly = bucket.window === "weekly" || id.endsWith("-weekly");
  const kind = is5h ? "session" : isWeekly ? "weekly" : "other";
  const label = is5h
    ? "5-hour"
    : isWeekly
      ? "Weekly"
      : (bucket.name ?? id).replace(/\s*Limit Remaining$/i, "").trim() || id;
  const windowDurationMins = is5h ? 300 : isWeekly ? 10_080 : undefined;
  const resetRaw = typeof bucket.reset_time === "string" ? bucket.reset_time.trim() : "";
  const resetsAt = resetRaw && Number.isFinite(Date.parse(resetRaw)) ? resetRaw : undefined;
  return {
    id,
    kind,
    label,
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
  };
}

/**
 * Parses `agy usage --json` output into `UsageLimits`, keeping only the Gemini Models
 * quota windows (Neon/Carbon/Hydrogen) and excluding third-party Claude/GPT windows.
 */
export function parseAgyUsage(raw: string, checkedAt = new Date().toISOString()): UsageLimits | undefined {
  let payload: AgyUsagePayload;
  try {
    payload = JSON.parse(raw) as AgyUsagePayload;
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== "object") return undefined;
  if (payload.status && payload.status !== "SUCCESS") {
    return {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed", message: payload.error || `agy status: ${payload.status}` },
    };
  }

  const data = payload.command?.data;
  const byId = new Map<string, UsageWindow>();
  const groups = Array.isArray(data?.groups) && data.groups.length > 0 ? data.groups : [{ buckets: data?.buckets }];
  for (const group of groups) {
    for (const bucket of group?.buckets ?? []) {
      if (!isGeminiBucket(bucket, group?.name)) continue;
      const win = bucketToWindow(bucket);
      if (win) byId.set(win.id, win);
    }
  }
  const windows = [...byId.values()].sort((a, b) => windowOrder(a) - windowOrder(b));
  if (windows.length === 0) {
    return {
      checkedAt,
      windows: [],
      unavailable: { reason: "noGeminiQuota", message: "No Gemini quota reported by agy" },
    };
  }
  return { checkedAt, windows };
}

function normalizeGeminiWindow(window: UsageWindow): UsageWindow {
  const id = window.id.toLowerCase();
  if (id === "gemini-5h" || (id.startsWith("gemini-") && window.windowDurationMins === 300)) {
    return window.label === "5-hour" ? window : { ...window, label: "5-hour" };
  }
  if (id === "gemini-weekly" || (id.startsWith("gemini-") && window.windowDurationMins === 10_080)) {
    return window.label === "Weekly" ? window : { ...window, label: "Weekly" };
  }
  const label = window.label.replace(/^Gemini\s*[·:-]\s*/i, "").trim() || window.label;
  return label === window.label ? window : { ...window, label };
}

/** Extracts only Gemini quota windows from T3's Antigravity provider status, dropping `3p-*` buckets. */
export function extractT3GeminiWindows(provider: ProviderStatus | undefined): UsageWindow[] {
  return (provider?.usageLimits?.windows ?? [])
    .filter(isGeminiWindow)
    .map(normalizeGeminiWindow)
    .sort((a, b) => windowOrder(a) - windowOrder(b));
}

export function hasT3GeminiUsage(provider: ProviderStatus | undefined): boolean {
  return extractT3GeminiWindows(provider).length > 0;
}

/**
 * Builds the displayed Antigravity `ProviderStatus`, preferring T3's native Gemini windows
 * (T3 Code 0.1.14+), falling back to local `agy usage --json`, and always excluding third-party
 * (`3p-*`) Claude & GPT shared windows.
 */
export function mergeAntigravityUsage(
  provider: ProviderStatus | undefined,
  agyLimits: UsageLimits | undefined,
): ProviderStatus | undefined {
  if (!provider && !agyLimits) return undefined;
  const base: ProviderStatus = provider ?? {
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    status: "ready",
  };
  if (base.enabled === false || base.status === "disabled") return base;

  const t3Gemini = extractT3GeminiWindows(base);
  if (t3Gemini.length > 0) {
    return {
      ...base,
      usageLimits: {
        ...base.usageLimits,
        windows: t3Gemini,
      },
    };
  }

  if (agyLimits && agyLimits.windows.length > 0) {
    return { ...base, usageLimits: agyLimits };
  }

  if (base.usageLimits?.needsUsageAccess) {
    return {
      ...base,
      usageLimits: {
        checkedAt: base.usageLimits.checkedAt,
        windows: [],
        needsUsageAccess: true,
      },
    };
  }

  if (agyLimits) return { ...base, usageLimits: agyLimits };
  if (base.usageLimits?.unavailable) {
    return {
      ...base,
      usageLimits: {
        checkedAt: base.usageLimits.checkedAt,
        windows: [],
        unavailable: base.usageLimits.unavailable,
      },
    };
  }
  return { ...base, usageLimits: undefined };
}

export interface FetchAgyOptions {
  bin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function fetchAgyUsage(options: FetchAgyOptions = {}): Promise<UsageLimits> {
  const checkedAt = new Date().toISOString();
  const bin = options.bin ?? findAgyCli();
  if (!bin) {
    return {
      checkedAt,
      windows: [],
      unavailable: { reason: "notInstalled", message: "agy CLI not found" },
    };
  }
  if (options.signal?.aborted) {
    return {
      checkedAt,
      windows: [],
      unavailable: { reason: "aborted", message: "agy usage cancelled" },
    };
  }

  return new Promise((resolve) => {
    // Pass `--log-file /dev/null` so repeated polls do not accumulate thousands of CLI log files.
    const child = spawn(bin, ["--log-file", os.devNull, "usage", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const terminate = (isTimeout = false) => {
      if (isTimeout) timedOut = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }, KILL_GRACE_MS);
        killTimer.unref();
      }
    };

    const timeout = setTimeout(() => terminate(true), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timeout.unref();

    const onAbort = () => terminate(false);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (limits: UsageLimits) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(limits);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = stdoutBytes + chunk.length > MAX_OUTPUT_BYTES ? chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = stderrBytes + chunk.length > MAX_OUTPUT_BYTES ? chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (error) => {
      finish({
        checkedAt: new Date().toISOString(),
        windows: [],
        unavailable: { reason: "probeFailed", message: error.message || "agy usage failed" },
      });
    });

    child.on("close", (code, signal) => {
      const now = new Date().toISOString();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const parsed = stdout ? parseAgyUsage(stdout, now) : undefined;
      if (parsed && parsed.windows.length > 0) {
        finish(parsed);
        return;
      }
      if (parsed && code === 0 && !signal) {
        finish(parsed);
        return;
      }
      const detail =
        (timedOut ? "agy usage timed out" : "") ||
        stderr.trim().split("\n")[0] ||
        (signal ? `agy usage killed (${signal})` : code ? `agy usage exited (${code})` : "agy usage failed");
      finish({
        checkedAt: now,
        windows: [],
        unavailable: { reason: "probeFailed", message: detail },
      });
    });
  });
}

/** Background poller for `agy usage --json` so the TUI never blocks on CLI fetches. */
export class AgyUsagePoller {
  limits: UsageLimits | undefined;
  loading = false;

  private timer: NodeJS.Timeout | undefined;
  private controller: AbortController | undefined;
  private lastStarted = 0;
  private failures = 0;
  private active = false;
  private stopped = false;

  constructor(
    private readonly onChange: () => void,
    private readonly refreshMs = DEFAULT_REFRESH_MS,
    private readonly fetcher: (options: FetchAgyOptions) => Promise<UsageLimits> = fetchAgyUsage,
  ) {}

  setActive(active: boolean): void {
    if (this.stopped || this.active === active) return;
    this.active = active;
    if (active) {
      this.refresh();
    } else {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.controller?.abort();
      this.controller = undefined;
      this.loading = false;
    }
  }

  refresh(force = false): void {
    if (this.stopped || !this.active || this.controller) return;
    const now = Date.now();
    if (!force && this.lastStarted > 0 && now - this.lastStarted < Math.min(30_000, this.refreshMs)) {
      this.scheduleNext(this.refreshMs - (now - this.lastStarted));
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.lastStarted = now;
    this.loading = true;
    const controller = new AbortController();
    this.controller = controller;
    this.onChange();

    void this.fetcher({ signal: controller.signal })
      .then((next) => {
        if (this.stopped || !this.active || this.controller !== controller) return;
        const ok = next.windows.length > 0;
        this.failures = ok ? 0 : this.failures + 1;
        // Keep last good windows if a transient refresh fails rather than wiping the panel.
        if (ok || !this.limits || this.limits.windows.length === 0) {
          this.limits = next;
        }
        if (next.unavailable?.reason !== "notInstalled") {
          const delay = ok ? this.refreshMs : Math.min(MAX_BACKOFF_MS, this.refreshMs * 2 ** Math.min(this.failures - 1, 3));
          this.scheduleNext(delay);
        }
      })
      .finally(() => {
        if (this.controller === controller) this.controller = undefined;
        this.loading = false;
        if (!this.stopped) this.onChange();
      });
  }

  stop(): void {
    this.stopped = true;
    this.active = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.loading = false;
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || !this.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, Math.max(1_000, delayMs));
    this.timer.unref();
  }
}
