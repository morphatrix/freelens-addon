import { buildTree } from "../common/inventory";
import { entriesFromInventory } from "../common/search";
import { IPC } from "../common/types";
import { createInventoryView, fetchInventory, fetchRecentTasks } from "./vim/inventory";
import { VimFault } from "./vim/soap";

import type { HostConfig, HostState, VsObject, VsTask } from "../common/types";
import type { SearchIndex } from "./search-index";
import type { VimSession } from "./vim/session";

/** What the watcher needs of a VimSession, including its anti-lockout flags. */
export type WatchedSession = Pick<
  VimSession,
  "call" | "serviceContent" | "sessionKey" | "login" | "authRefused" | "loginBlocked" | "loginError"
>;

/** The vCenter requests of a poll, replaceable in tests. */
export interface WatcherApi {
  createView(s: WatchedSession): Promise<string>;
  inventory(s: WatchedSession, viewId: string): Promise<VsObject[]>;
  tasks(s: WatchedSession): Promise<VsTask[]>;
  currentTime(s: WatchedSession): Promise<void>;
}

export interface HostWatcherDeps {
  hosts(): HostConfig[];
  session(hostId: string): Promise<WatchedSession>;
  emit(channel: string, ...args: unknown[]): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  api?: WatcherApi;
  index?: Pick<SearchIndex, "set" | "drop" | "indexedAt">;
  now?(): number;
}

const SELECTED_INTERVAL_MS = 5000;
const OTHER_INTERVAL_MS = 30000;
const MAX_TASKS = 50;
export const INDEX_INTERVAL_MS = 300_000;

const CURRENT_TIME = `<CurrentTime><_this type="ServiceInstance">ServiceInstance</_this></CurrentTime>`;

const defaultApi: WatcherApi = {
  createView: (s) => createInventoryView(s),
  inventory: (s, viewId) => fetchInventory(s, viewId),
  tasks: (s) => fetchRecentTasks(s),
  currentTime: async (s) => {
    await s.call(CURRENT_TIME);
  },
};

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
  timer?: unknown;
  tasks: Map<string, VsTask>;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The auth state of a blocked session, or undefined when its logins are allowed. */
function authState(hostId: string, s: WatchedSession): HostState | undefined {
  if (s.authRefused) return { hostId, status: "auth", error: "identifiants refuses" };
  if (s.loginBlocked) {
    return {
      hostId,
      status: "auth",
      error: `connexion bloquee apres un echec de login : ${s.loginError ?? "erreur"}`,
    };
  }
  return undefined;
}

/**
 * Polls the vCenters: the selected one every 5 s (inventory and recent tasks), the others every 30 s
 * (CurrentTime, for the up/down state and to keep the session alive). One request chain in flight per host;
 * a late answer of a host that is no longer selected, was deleted or was reconfigured is dropped.
 * Anti-lockout: a host whose session refuses logins is in state auth and gets no request at all, no timer
 * either, until unblock.
 */
export class HostWatcher {
  private readonly runtimes = new Map<string, Runtime>();
  /** ContainerView of each session object: a new session (dropped and rebuilt) gets a view of its own. */
  private readonly views = new WeakMap<WatchedSession, string>();
  private selected?: string;
  private running = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly api: WatcherApi;
  private readonly now: () => number;

  constructor(private readonly deps: HostWatcherDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.api = deps.api ?? defaultApi;
    this.now = deps.now ?? Date.now;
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
    if (rt && previous !== this.selected) this.pollOrRerun(rt);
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

  /**
   * Explicit user action: the caller has reset (or replaced) the host's session. Back to connecting, and one
   * poll now; the answer of a poll started before is dropped.
   */
  unblock(hostId: string): void {
    this.sync();
    const rt = this.runtimes.get(hostId);
    if (!rt) return;
    rt.gen++;
    this.setState(rt, { hostId, status: "connecting" });
    this.schedule(rt);
    this.pollOrRerun(rt);
  }

  /**
   * The host's session is being replaced: the answer of a poll in flight on the old session is dropped. The state
   * and the timer are left as they are (a host in auth stays silent).
   */
  invalidate(hostId: string): void {
    const rt = this.runtimes.get(hostId);
    if (rt) rt.gen++;
  }

  states(): HostState[] {
    return this.deps
      .hosts()
      .map((h) => this.runtimes.get(h.id)?.state)
      .filter((s): s is HostState => s !== undefined);
  }

  private pollOrRerun(rt: Runtime): void {
    if (rt.inflight) rt.rerun = true;
    else void this.poll(rt);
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
      const key = JSON.stringify(host);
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
          tasks: new Map(),
        };
        this.runtimes.set(host.id, created);
        this.schedule(created);
        changed = true;
      } else if (rt.key !== key) {
        rt.host = host;
        rt.key = key;
        rt.gen++;
        this.forceIndex(rt);
        this.deps.index?.drop(host.id);
        rt.tasks = new Map();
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
    if (!this.running || rt.state.status === "auth") return;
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

  /** Puts the host in auth and stops its timer: nothing is sent for it until unblock. */
  private toAuth(rt: Runtime, state: HostState): void {
    this.setState(rt, state);
    this.clearTimer(rt.timer);
    rt.timer = undefined;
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

  private mergeTasks(rt: Runtime, tasks: VsTask[]): VsTask[] {
    for (const t of tasks) rt.tasks.set(t.key, t);
    const kept = [...rt.tasks.values()]
      .sort((a, b) => (a.queued < b.queued ? 1 : a.queued > b.queued ? -1 : 0))
      .slice(0, MAX_TASKS);
    rt.tasks = new Map(kept.map((t) => [t.key, t]));
    return kept;
  }

  /** Inventory through the session's ContainerView; a view lost after a relogin is recreated once. */
  private async inventory(s: WatchedSession): Promise<VsObject[]> {
    let view = this.views.get(s);
    if (!view) {
      view = await this.api.createView(s);
      this.views.set(s, view);
    }
    try {
      return await this.api.inventory(s, view);
    } catch (e) {
      if (!(e instanceof VimFault && e.fault === "ManagedObjectNotFound")) throw e;
    }
    this.views.delete(s);
    view = await this.api.createView(s);
    this.views.set(s, view);
    return this.api.inventory(s, view);
  }

  private forceIndex(rt: Runtime): void {
    rt.forceIndex = true;
    rt.forceSeq++;
  }

  private indexDue(rt: Runtime, index: Pick<SearchIndex, "indexedAt">): boolean {
    if (rt.forceIndex) return true;
    const at = index.indexedAt(rt.host.id);
    const last = Math.max(at ?? -Infinity, rt.indexTriedAt ?? -Infinity);
    return this.now() - last >= INDEX_INTERVAL_MS;
  }

  /** Stores a read; the force flag is cleared only if no refresh set it again while the read was in flight. */
  private storeIndex(rt: Runtime, id: string, objs: VsObject[], seq: number): void {
    const index = this.deps.index;
    if (!index) return;
    index.set(id, entriesFromInventory(id, objs), this.now());
    if (rt.forceSeq === seq) rt.forceIndex = false;
  }

  private async poll(rt: Runtime): Promise<void> {
    if (rt.inflight || !this.running || rt.state.status === "auth") return;
    rt.inflight = true;
    const gen = rt.gen;
    const id = rt.host.id;
    let s: WatchedSession | undefined;
    try {
      s = await this.deps.session(id);
      if (!this.current(rt, gen)) return;
      const blocked = authState(id, s);
      if (blocked) {
        this.toAuth(rt, blocked);
        return;
      }
      if (!s.sessionKey()) await s.login();
      const sc = await s.serviceContent();
      const index = this.deps.index;
      if (this.selected === id) {
        const seq = rt.forceSeq;
        const objs = await this.inventory(s);
        if (!this.current(rt, gen) || this.selected !== id) return;
        this.storeIndex(rt, id, objs, seq);
        this.safeEmit(IPC.evInventory, id, objs, buildTree(objs));
        const tasks = await this.api.tasks(s);
        if (!this.current(rt, gen) || this.selected !== id) return;
        this.safeEmit(IPC.evTasks, id, this.mergeTasks(rt, tasks));
      } else if (index && this.indexDue(rt, index)) {
        rt.indexTriedAt = this.now();
        rt.forceIndex = false;
        const seq = rt.forceSeq;
        const objs = await this.inventory(s);
        if (!this.current(rt, gen)) return;
        this.storeIndex(rt, id, objs, seq);
      } else {
        await this.api.currentTime(s);
      }
      if (!this.current(rt, gen)) return;
      const { version, build, apiVersion } = sc.about;
      this.setState(rt, {
        hostId: id,
        status: "up",
        ...(version ? { version } : {}),
        ...(build ? { build } : {}),
        ...(apiVersion ? { apiVersion } : {}),
      });
    } catch (e) {
      if (!this.current(rt, gen)) return;
      const blocked = s && authState(id, s);
      if (blocked) this.toAuth(rt, blocked);
      else this.setState(rt, { hostId: id, status: "down", error: messageOf(e) });
    } finally {
      rt.inflight = false;
      if (rt.rerun) {
        rt.rerun = false;
        if (this.running && this.runtimes.get(id) === rt) void this.poll(rt);
      }
    }
  }
}
