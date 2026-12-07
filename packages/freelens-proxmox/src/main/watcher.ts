import { entriesFromResources } from "../common/search";
import { IPC } from "../common/types";
import { isUpid, parseResources } from "../common/validate";

import type { HostConfig, HostState, PveResource, PveTask } from "../common/types";
import type { PveTransport } from "./pve/client";
import type { SearchIndex } from "./search-index";

export interface HostWatcherDeps {
  hosts(): HostConfig[];
  transport(hostId: string): Promise<PveTransport>;
  emit(channel: string, ...args: unknown[]): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  index?: Pick<SearchIndex, "set" | "drop" | "indexedAt">;
  now?(): number;
  /** Learns the cluster nodes, or tries the entered node while a fallback serves the host. Never rejects in practice. */
  maintain?(hostId: string): Promise<void>;
  /** Name of the fallback node serving the host, undefined on the entered node. */
  via?(hostId: string): string | undefined;
  /** Certificate changes seen on the host's other nodes, undefined when there is none. */
  warning?(hostId: string): string | undefined;
}

const SELECTED_INTERVAL_MS = 5000;
const OTHER_INTERVAL_MS = 30000;
const MAX_TASKS = 50;
export const INDEX_INTERVAL_MS = 300_000;
export const MAINTAIN_INTERVAL_MS = 300_000;

interface Runtime {
  host: HostConfig;
  key: string;
  state: HostState;
  gen: number;
  inflight: boolean;
  rerun: boolean;
  forceIndex: boolean;
  /** Bumped at each force request, to tell a request made during a read from the one that read serves. */
  forceSeq: number;
  indexTriedAt?: number;
  maintainedAt?: number;
  timer?: unknown;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The fields whose change restarts the host: the learned cluster nodes are left out. */
const changeKey = (host: HostConfig): string => {
  const { fallbacks: _f, primaryNode: _p, ...rest } = host;
  return JSON.stringify(rest);
};

/** Defensive parse of /cluster/tasks: entries without a valid UPID are skipped. Newest first, 50 at most. */
function parseTasks(raw: unknown): PveTask[] {
  if (!Array.isArray(raw)) return [];
  const out: PveTask[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (!isUpid(r.upid)) continue;
    if (typeof r.node !== "string" || typeof r.type !== "string" || typeof r.user !== "string") continue;
    if (typeof r.starttime !== "number" || !Number.isFinite(r.starttime)) continue;
    const task: PveTask = {
      upid: r.upid,
      node: r.node,
      type: r.type,
      id: typeof r.id === "string" ? r.id : "",
      user: r.user,
      starttime: r.starttime,
    };
    if (typeof r.status === "string") task.status = r.status;
    if (typeof r.endtime === "number" && Number.isFinite(r.endtime)) task.endtime = r.endtime;
    out.push(task);
  }
  return out.sort((a, b) => b.starttime - a.starttime).slice(0, MAX_TASKS);
}

/**
 * Polls the hosts: the selected one every 5 s (resources and tasks), the others every 30 s (version,
 * for the up/down state). One request chain in flight per host; a late answer of a host that is no
 * longer selected, was deleted or was reconfigured is dropped.
 */
export class HostWatcher {
  private readonly runtimes = new Map<string, Runtime>();
  private selected?: string;
  private running = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly deps: HostWatcherDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.now = deps.now ?? Date.now;
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  start(): void {
    this.running = true;
    this.sync();
    for (const rt of this.runtimes.values()) void this.poll(rt);
  }

  stop(): void {
    this.running = false;
    for (const rt of this.runtimes.values()) {
      this.clearTimer(rt.timer);
      rt.timer = undefined;
      rt.gen++;
    }
  }

  select(hostId: string | undefined): void {
    const previous = this.selected;
    this.selected = hostId !== undefined && this.runtimes.has(hostId) ? hostId : undefined;
    for (const id of [previous, this.selected]) {
      const rt = id ? this.runtimes.get(id) : undefined;
      if (rt) this.schedule(rt);
    }
    const rt = this.selected ? this.runtimes.get(this.selected) : undefined;
    if (rt && previous !== this.selected) {
      if (rt.inflight) rt.rerun = true;
      else void this.poll(rt);
    }
  }

  /** Takes the host list into account (added, changed, deleted hosts) and polls everything now. */
  async refresh(): Promise<void> {
    this.sync();
    for (const rt of this.runtimes.values()) this.forceIndex(rt);
    await Promise.all(
      [...this.runtimes.values()].map((rt) => {
        if (rt.inflight) {
          rt.rerun = true;
          return Promise.resolve();
        }
        return this.poll(rt);
      }),
    );
  }

  states(): HostState[] {
    return this.deps
      .hosts()
      .map((h) => this.runtimes.get(h.id)?.state)
      .filter((s): s is HostState => s !== undefined);
  }

  private sync(): void {
    const hosts = this.deps.hosts();
    let changed = false;
    const ids = new Set(hosts.map((h) => h.id));
    for (const [id, rt] of this.runtimes) {
      if (ids.has(id)) continue;
      this.clearTimer(rt.timer);
      rt.gen++;
      this.runtimes.delete(id);
      this.deps.index?.drop(id);
      if (this.selected === id) this.selected = undefined;
      changed = true;
    }
    for (const host of hosts) {
      const key = changeKey(host);
      const rt = this.runtimes.get(host.id);
      if (!rt) {
        const created: Runtime = {
          host,
          key,
          state: { hostId: host.id, status: "connecting" },
          gen: 0,
          inflight: false,
          rerun: false,
          forceIndex: true,
          forceSeq: 0,
        };
        this.runtimes.set(host.id, created);
        this.schedule(created);
        changed = true;
      } else if (rt.key !== key) {
        rt.host = host;
        rt.key = key;
        rt.gen++;
        rt.maintainedAt = undefined;
        this.forceIndex(rt);
        this.deps.index?.drop(host.id);
        rt.state = { hostId: host.id, status: "connecting" };
        this.schedule(rt);
        changed = true;
      }
    }
    if (changed) this.emitStates();
  }

  private schedule(rt: Runtime): void {
    this.clearTimer(rt.timer);
    rt.timer = undefined;
    if (!this.running) return;
    const ms = this.selected === rt.host.id ? SELECTED_INTERVAL_MS : OTHER_INTERVAL_MS;
    rt.timer = this.setTimer(() => {
      this.schedule(rt);
      void this.poll(rt);
    }, ms);
  }

  private current(rt: Runtime, gen: number): boolean {
    return this.running && rt.gen === gen && this.runtimes.get(rt.host.id) === rt;
  }

  private setState(rt: Runtime, state: HostState): void {
    if (JSON.stringify(rt.state) === JSON.stringify(state)) return;
    rt.state = state;
    this.emitStates();
  }

  /** A throwing broadcast must neither mark the host down nor escape as an unhandled rejection. */
  private safeEmit(channel: string, ...args: unknown[]): void {
    try {
      this.deps.emit(channel, ...args);
    } catch {
      // Nothing to do: the next change emits again.
    }
  }

  private emitStates(): void {
    this.safeEmit(IPC.evHostsState, this.states());
  }

  private async poll(rt: Runtime): Promise<void> {
    if (rt.inflight || !this.running) return;
    rt.inflight = true;
    const gen = rt.gen;
    const id = rt.host.id;
    try {
      const t = await this.deps.transport(id);
      let version = rt.state.version;
      if (this.selected === id) {
        const seq = rt.forceSeq;
        const resources = parseResources(await t.request("GET", "/cluster/resources"));
        if (!this.current(rt, gen) || this.selected !== id) return;
        this.storeIndex(rt, id, resources, seq);
        this.safeEmit(IPC.evResources, id, resources);
        const tasks = parseTasks(await t.request("GET", "/cluster/tasks"));
        if (!this.current(rt, gen) || this.selected !== id) return;
        this.safeEmit(IPC.evTasks, id, tasks);
        if (version === undefined) {
          version = await this.readVersion(t);
        }
      } else {
        const index = this.deps.index;
        if (index && this.indexDue(rt, index)) {
          rt.indexTriedAt = this.now();
          rt.forceIndex = false;
          const seq = rt.forceSeq;
          const resources = parseResources(await t.request("GET", "/cluster/resources"));
          if (!this.current(rt, gen)) return;
          this.storeIndex(rt, id, resources, seq);
        }
        version = await this.readVersion(t, true);
      }
      if (!this.current(rt, gen)) return;
      this.setUp(rt, version);
      // After the reads, so the state is not held back; the active node may change, so via and warning are read again.
      if (await this.maintain(rt)) {
        if (this.current(rt, gen) && rt.state.status === "up") this.setUp(rt, version);
      }
    } catch (e) {
      if (this.current(rt, gen)) this.setState(rt, { hostId: id, status: "down", error: messageOf(e) });
    } finally {
      rt.inflight = false;
      if (rt.rerun) {
        rt.rerun = false;
        if (this.running && this.runtimes.get(id) === rt) void this.poll(rt);
      }
    }
  }

  private setUp(rt: Runtime, version: string | undefined): void {
    const id = rt.host.id;
    const via = this.deps.via?.(id);
    const warning = this.deps.warning?.(id);
    this.setState(rt, {
      hostId: id,
      status: "up",
      ...(version ? { version } : {}),
      ...(via ? { via } : {}),
      ...(warning ? { warning } : {}),
    });
  }

  /** Runs the maintenance when due (first success, then every 5 min). True when it ran. Never throws. */
  private async maintain(rt: Runtime): Promise<boolean> {
    const maintain = this.deps.maintain;
    if (!maintain) return false;
    if (rt.maintainedAt !== undefined && this.now() - rt.maintainedAt < MAINTAIN_INTERVAL_MS) return false;
    rt.maintainedAt = this.now();
    try {
      await maintain(rt.host.id);
    } catch {
      // The next due poll tries again; the host state is not affected.
    }
    return true;
  }

  private forceIndex(rt: Runtime): void {
    rt.forceIndex = true;
    rt.forceSeq++;
  }

  /** Stores a read; the force flag is cleared only if no refresh set it again while the read was in flight. */
  private storeIndex(rt: Runtime, id: string, resources: PveResource[], seq: number): void {
    const index = this.deps.index;
    if (!index) return;
    index.set(id, entriesFromResources(id, resources), this.now());
    if (rt.forceSeq === seq) rt.forceIndex = false;
  }

  private indexDue(rt: Runtime, index: Pick<SearchIndex, "indexedAt">): boolean {
    if (rt.forceIndex) return true;
    const at = index.indexedAt(rt.host.id);
    const last = Math.max(at ?? -Infinity, rt.indexTriedAt ?? -Infinity);
    return this.now() - last >= INDEX_INTERVAL_MS;
  }

  private async readVersion(t: PveTransport, strict = false): Promise<string | undefined> {
    try {
      const v = await t.request<{ version?: unknown }>("GET", "/version");
      return typeof v?.version === "string" ? v.version : undefined;
    } catch (e) {
      if (strict) throw e;
      return undefined;
    }
  }
}
