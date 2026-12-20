import type {
  ProjectShell,
  ProviderStatus,
  ServerConfigStreamItem,
  ShellStreamItem,
  ShellThread,
  ThreadStreamItem,
  TurnItem,
} from "./protocol.js";

export type LocatedThread = ShellThread & { location: "active" | "archive" };

/** Thread list kept in sync with `orchestration.subscribeShell`. */
export class ShellState {
  readonly threads = new Map<string, LocatedThread>();
  readonly projects = new Map<string, ProjectShell>();
  sequence = -1;
  loaded = false;

  apply(item: ShellStreamItem): boolean {
    switch (item.kind) {
      case "snapshot": {
        if (item.resolvedRepositoryIdentityRoots !== undefined) {
          // Enrichment patch: refreshed projects only, with deliberately empty thread lists.
          for (const project of item.snapshot.projects ?? []) this.projects.set(project.id, project);
          return true;
        }
        this.threads.clear();
        for (const thread of item.snapshot.threads ?? []) this.threads.set(thread.id, { ...thread, location: "active" });
        for (const thread of item.snapshot.archivedThreads ?? []) this.threads.set(thread.id, { ...thread, location: "archive" });
        this.projects.clear();
        for (const project of item.snapshot.projects ?? []) this.projects.set(project.id, project);
        this.sequence = item.snapshot.snapshotSequence ?? -1;
        this.loaded = true;
        return true;
      }
      case "thread.updated":
        if (!this.accept(item.sequence)) return false;
        this.threads.set(item.thread.id, { ...item.thread, location: item.location });
        return true;
      case "thread.removed": {
        if (!this.accept(item.sequence)) return false;
        const existing = this.threads.get(item.threadId);
        if (existing && existing.location === item.location) this.threads.delete(item.threadId);
        return true;
      }
      case "project.updated":
        if (!this.accept(item.sequence)) return false;
        this.projects.set(item.project.id, item.project);
        return true;
      case "project.removed":
        if (!this.accept(item.sequence)) return false;
        this.projects.delete(item.projectId);
        return true;
      default:
        return false;
    }
  }

  private accept(sequence: number | undefined): boolean {
    if (typeof sequence !== "number") return true;
    if (sequence <= this.sequence) return false;
    this.sequence = sequence;
    return true;
  }
}

/** Bounds memory for very long conversations; the oldest items are dropped first. */
export const MAX_THREAD_ITEMS = 3000;

/** True when T3 withheld part of an item's body on the wire and `getTurnItem` can fetch it. */
export function hasOmittedBody(item: TurnItem): boolean {
  if (item.outputOmitted || item.textOmitted || item.promptOmitted || item.resultOmitted) return true;
  if (item.type === "file_change" && !item.diffStr && !item.oldStr && !item.newStr) return true;
  return false;
}

const tsMs = (iso: string | undefined): number => {
  if (!iso) return NaN;
  return Date.parse(iso);
};

function hydrateFromProjection(
  item: TurnItem,
  messages: Map<string, string>,
  subagents: Map<string, { prompt?: string; result?: string | null; promptOmitted?: boolean; resultOmitted?: boolean }>,
): TurnItem {
  let next = item;
  if (next.textOmitted && next.messageId && messages.has(next.messageId)) {
    next = { ...next, text: messages.get(next.messageId)!, textOmitted: undefined };
  }
  if ((next.promptOmitted || next.resultOmitted) && next.subagentId) {
    const sub = subagents.get(next.subagentId);
    if (sub) {
      const patched: TurnItem = { ...next };
      if (patched.promptOmitted && !sub.promptOmitted && typeof sub.prompt === "string") {
        patched.prompt = sub.prompt;
        patched.promptOmitted = undefined;
      }
      if (patched.resultOmitted && !sub.resultOmitted && typeof sub.result === "string") {
        patched.result = sub.result;
        patched.resultOmitted = undefined;
      }
      next = patched;
    }
  }
  return next;
}

/** Preserves previously hydrated fields when a wire update with the same timestamp omits them. */
function preserveHydrated(existing: TurnItem | undefined, incoming: TurnItem): TurnItem {
  if (!existing) return incoming;
  if (existing.updatedAt && incoming.updatedAt && existing.updatedAt !== incoming.updatedAt) return incoming;
  let next = incoming;
  if (incoming.outputOmitted && !existing.outputOmitted && existing.output !== undefined) {
    next = { ...next, output: existing.output, outputOmitted: undefined };
  }
  if (incoming.textOmitted && !existing.textOmitted && typeof existing.text === "string" && existing.text) {
    next = { ...next, text: existing.text, textOmitted: undefined };
  }
  if (incoming.promptOmitted && !existing.promptOmitted && typeof existing.prompt === "string" && existing.prompt) {
    next = { ...next, prompt: existing.prompt, promptOmitted: undefined };
  }
  if (incoming.resultOmitted && !existing.resultOmitted && typeof existing.result === "string" && existing.result) {
    next = { ...next, result: existing.result, resultOmitted: undefined };
  }
  if (incoming.type === "file_change" && !incoming.diffStr && !incoming.oldStr && !incoming.newStr) {
    if (existing.diffStr || existing.oldStr || existing.newStr) {
      next = {
        ...next,
        ...(existing.diffStr !== undefined ? { diffStr: existing.diffStr } : {}),
        ...(existing.oldStr !== undefined ? { oldStr: existing.oldStr } : {}),
        ...(existing.newStr !== undefined ? { newStr: existing.newStr } : {}),
      };
    }
  }
  return next;
}

/** One conversation kept in sync with `orchestration.subscribeThread`. */
export class ThreadState {
  readonly items = new Map<string, TurnItem>();
  sequence = -1;
  loaded = false;
  hasMoreHistory = false;
  title: string | undefined;
  providerInstanceId: string | undefined;
  error: string | undefined;
  version = 0;
  private sortedCache: TurnItem[] | undefined;

  constructor(readonly threadId: string) {}

  apply(item: ThreadStreamItem | { kind: string }): boolean {
    if (item.kind === "snapshot") {
      const snapshot = item as Extract<ThreadStreamItem, { kind: "snapshot" }>;
      const projection = snapshot.projection ?? {};
      this.items.clear();
      const messages = new Map<string, string>();
      for (const msg of projection.messages ?? []) {
        if (typeof msg?.id === "string" && typeof msg.text === "string") messages.set(msg.id, msg.text);
      }
      const subagents = new Map<string, { prompt?: string; result?: string | null; promptOmitted?: boolean; resultOmitted?: boolean }>();
      for (const sub of projection.subagents ?? []) {
        if (typeof sub?.id === "string") subagents.set(sub.id, sub);
      }
      const visible = projection.visibleTurnItems;
      const source = visible
        ? visible.map((entry) => (entry.item ?? entry) as TurnItem)
        : (projection.turnItems ?? []);
      for (const turnItem of source) {
        if (turnItem?.id) this.items.set(turnItem.id, hydrateFromProjection(turnItem, messages, subagents));
      }
      if (projection.thread) {
        this.title = projection.thread.title ?? this.title;
        this.providerInstanceId = projection.thread.providerInstanceId ?? this.providerInstanceId;
      }
      this.hasMoreHistory = Boolean(snapshot.hasMoreHistory);
      this.sequence = snapshot.snapshotSequence ?? -1;
      this.loaded = true;
      this.error = undefined;
      this.trim();
      this.changed();
      return true;
    }
    if (item.kind !== "event") return false;
    const { sequence, event } = item as Extract<ThreadStreamItem, { kind: "event" }>;
    if (typeof sequence === "number") {
      if (sequence <= this.sequence) return false;
      this.sequence = sequence;
    }
    const payload = event?.payload as Record<string, any> | undefined;
    if (!payload) return false;
    switch (event.type) {
      case "turn-item.updated": {
        if (typeof payload.id !== "string") return false;
        const existing = this.items.get(payload.id);
        // Every update carries the whole item, so partial streaming text simply replaces.
        const next = preserveHydrated(existing, payload as TurnItem);
        this.items.set(payload.id, next);
        const trimmed = this.trim();
        this.updateSortedCache(existing, next, trimmed);
        this.version++;
        return true;
      }
      default:
        if (event.type.startsWith("thread.") && typeof payload.id === "string" && payload.id === this.threadId) {
          if (typeof payload.title === "string") this.title = payload.title;
          if (typeof payload.providerInstanceId === "string") this.providerInstanceId = payload.providerInstanceId;
          this.version++;
          return true;
        }
        return false;
    }
  }

  /** Merges a full item fetched via `orchestration.getTurnItem` if the item is still present. */
  hydrateItem(full: TurnItem): boolean {
    if (!full?.id) return false;
    const existing = this.items.get(full.id);
    if (!existing) return false;
    const existingTs = tsMs(existing.updatedAt);
    const fullTs = tsMs(full.updatedAt);
    if (Number.isFinite(existingTs) && Number.isFinite(fullTs) && fullTs < existingTs) return false;
    const merged: TurnItem = {
      ...existing,
      ...full,
      outputOmitted: full.outputOmitted ? true : undefined,
      textOmitted: full.textOmitted ? true : undefined,
      promptOmitted: full.promptOmitted ? true : undefined,
      resultOmitted: full.resultOmitted ? true : undefined,
    };
    this.items.set(full.id, merged);
    this.updateSortedCache(existing, merged, false);
    this.version++;
    return true;
  }

  sorted(): TurnItem[] {
    if (!this.sortedCache) {
      this.sortedCache = [...this.items.values()].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    }
    return this.sortedCache;
  }

  /** Keeps `sortedCache` in sync in O(1) for the common streaming/append updates. */
  private updateSortedCache(existing: TurnItem | undefined, next: TurnItem, trimmed: boolean): void {
    if (!this.sortedCache) return;
    if (trimmed) {
      this.sortedCache = undefined;
      return;
    }
    const cache = this.sortedCache;
    if (existing) {
      if ((existing.ordinal ?? 0) !== (next.ordinal ?? 0)) {
        this.sortedCache = undefined;
        return;
      }
      for (let i = cache.length - 1; i >= 0; i--) {
        if (cache[i].id === next.id) {
          cache[i] = next;
          return;
        }
      }
      this.sortedCache = undefined;
      return;
    }
    const last = cache.length > 0 ? cache[cache.length - 1] : undefined;
    if (!last || (next.ordinal ?? 0) >= (last.ordinal ?? 0)) {
      cache.push(next);
    } else {
      this.sortedCache = undefined;
    }
  }

  private trim(): boolean {
    const excess = this.items.size - MAX_THREAD_ITEMS;
    if (excess <= 0) return false;
    if (excess === 1) {
      let oldestId: string | undefined;
      let oldestOrd = Infinity;
      for (const item of this.items.values()) {
        const ord = item.ordinal ?? 0;
        if (ord < oldestOrd) {
          oldestOrd = ord;
          oldestId = item.id;
        }
      }
      if (oldestId !== undefined) this.items.delete(oldestId);
    } else {
      const ordered = [...this.items.values()].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
      for (const old of ordered.slice(0, excess)) this.items.delete(old.id);
    }
    this.hasMoreHistory = true;
    return true;
  }

  private changed(): void {
    this.sortedCache = undefined;
    this.version++;
  }
}

/** Provider statuses (including usage-limit windows) from `subscribeServerConfig`. */
export class ProvidersState {
  readonly providers = new Map<string, ProviderStatus>();
  loaded = false;

  apply(item: ServerConfigStreamItem): boolean {
    let list: ProviderStatus[] | undefined;
    if (item.type === "snapshot") list = (item.config as { providers?: ProviderStatus[] } | undefined)?.providers;
    else if (item.type === "providerStatuses") list = (item.payload as { providers?: ProviderStatus[] } | undefined)?.providers;
    if (!Array.isArray(list)) return false;
    if (item.type === "snapshot") this.providers.clear();
    for (const provider of list) if (provider?.instanceId) this.providers.set(provider.instanceId, provider);
    this.loaded = true;
    return true;
  }
}
