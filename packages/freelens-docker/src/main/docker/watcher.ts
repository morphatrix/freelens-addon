import { IPC } from "../../common/types";
import { toStats, toSummary } from "./mapping";

import type Docker from "dockerode";

import type { ContainerStats, ContainerSummary, HostConfig, HostId, HostState } from "../../common/types";

export type DockerLike = Pick<Docker, "listContainers" | "getContainer" | "getEvents">;

export interface HostWatcherDeps {
  hosts: () => HostConfig[];
  docker: (h: HostConfig) => Promise<DockerLike>;
  emit: (channel: string, ...args: unknown[]) => void;
  listIntervalMs?: number;
  statsIntervalMs?: number;
}

const DEBOUNCE_MS = 500;
const CALL_TIMEOUT_MS = 15000;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 60000;
/** Stats requests in flight per host: half a connection, leaving channels to events, logs and exec. */
const STATS_CONCURRENCY = 4;
const WATCHED_ACTIONS = new Set(["start", "stop", "die", "destroy", "create", "rename", "health_status"]);

interface Runtime {
  host: HostConfig;
  state: HostState;
  containers: ContainerSummary[];
  stream?: NodeJS.ReadableStream;
  debounce?: ReturnType<typeof setTimeout>;
  reconnect?: ReturnType<typeof setTimeout>;
  backoff: number;
  generation: number;
  inflight?: Promise<void>;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Runs `fn` over `items` with at most `limit` calls pending at once; results in input order. */
async function settleLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]!) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export class HostWatcher {
  private readonly runtimes = new Map<HostId, Runtime>();
  private listTimer?: ReturnType<typeof setInterval>;
  private statsTimer?: ReturnType<typeof setInterval>;
  /** The stats batch open per host; a host gets no new batch until its last one has settled. */
  private readonly statsBusy = new Map<HostId, Promise<unknown>>();
  /** One controller per stats request in flight, aborted on deselect and stop. */
  private readonly statsAborts = new Set<AbortController>();
  private readonly timeouts = new Set<ReturnType<typeof setTimeout>>();
  private selected: HostId | null = null;
  private running = false;

  constructor(private readonly deps: HostWatcherDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.sync();
    this.listTimer = setInterval(() => {
      void this.refresh();
    }, this.deps.listIntervalMs ?? 30000);
    void this.refresh();
  }

  states(): HostState[] {
    return [...this.runtimes.values()].map((r) => ({ ...r.state }));
  }

  select(hostId: HostId | null): void {
    // Re-selecting the same host keeps its open requests; another host needs none of them.
    if (hostId !== this.selected) this.abortStats();
    this.selected = hostId;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    if (!this.running || hostId === null) return;
    this.statsTimer = setInterval(() => {
      void this.pollStats();
    }, this.deps.statsIntervalMs ?? 5000);
    void this.pollStats();
  }

  async refresh(hostId?: HostId): Promise<void> {
    if (!this.running) return;
    this.sync();
    const targets = [...this.runtimes.values()].filter((r) => hostId === undefined || r.host.id === hostId);
    await Promise.allSettled(targets.map((r) => this.refreshHost(r)));
  }

  private refreshHost(r: Runtime): Promise<void> {
    if (r.inflight) return r.inflight;
    const p = this.listHost(r).finally(() => {
      if (r.inflight === p) r.inflight = undefined;
      this.emitStates();
    });
    r.inflight = p;
    return p;
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        this.timeouts.delete(t);
        reject(new Error(`Timeout after ${CALL_TIMEOUT_MS / 1000}s`));
      }, CALL_TIMEOUT_MS);
      this.timeouts.add(t);
      const done = () => {
        clearTimeout(t);
        this.timeouts.delete(t);
      };
      p.then(
        (v) => {
          done();
          resolve(v);
        },
        (e: unknown) => {
          done();
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }

  stop(): void {
    this.running = false;
    if (this.listTimer) clearInterval(this.listTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.listTimer = undefined;
    this.statsTimer = undefined;
    for (const t of this.timeouts) clearTimeout(t);
    this.timeouts.clear();
    this.abortStats();
    this.statsBusy.clear();
    for (const r of this.runtimes.values()) this.dispose(r);
    this.runtimes.clear();
  }

  private sync(): void {
    const wanted = new Map(this.deps.hosts().map((h) => [h.id, h]));
    for (const [id, r] of this.runtimes) {
      if (!wanted.has(id)) {
        this.dispose(r);
        this.runtimes.delete(id);
      }
    }
    for (const [id, host] of wanted) {
      const existing = this.runtimes.get(id);
      if (existing) {
        existing.host = host;
        continue;
      }
      const r: Runtime = {
        host,
        state: { hostId: id, status: "connecting", running: 0, total: 0 },
        containers: [],
        backoff: BACKOFF_START_MS,
        generation: 0,
      };
      this.runtimes.set(id, r);
      void this.connectEvents(r);
    }
  }

  private dispose(r: Runtime): void {
    r.generation += 1;
    if (r.debounce) clearTimeout(r.debounce);
    if (r.reconnect) clearTimeout(r.reconnect);
    r.debounce = undefined;
    r.reconnect = undefined;
    r.stream?.removeAllListeners();
    // Keep a no-op error listener: destroy may still emit after listeners are removed.
    r.stream?.on("error", () => {});
    (r.stream as { destroy?: () => void } | undefined)?.destroy?.();
    r.stream = undefined;
  }

  private alive(r: Runtime): boolean {
    return this.running && this.runtimes.get(r.host.id) === r;
  }

  private emitStates(): void {
    if (!this.running) return;
    this.deps.emit(IPC.evHostsState, this.states());
  }

  private async listHost(r: Runtime): Promise<void> {
    const gen = r.generation;
    try {
      const list = await this.withTimeout(
        this.deps.docker(r.host).then((docker) => docker.listContainers({ all: true })),
      );
      if (!this.alive(r) || gen !== r.generation) return;
      r.containers = list.map(toSummary);
      r.state = {
        hostId: r.host.id,
        status: "up",
        running: r.containers.filter((c) => c.state === "running").length,
        total: r.containers.length,
      };
      this.deps.emit(IPC.evContainers, r.host.id, r.containers);
    } catch (e) {
      if (!this.alive(r) || gen !== r.generation) return;
      r.state = {
        hostId: r.host.id,
        status: "down",
        error: messageOf(e),
        running: 0,
        total: 0,
      };
    }
  }

  private async connectEvents(r: Runtime): Promise<void> {
    const gen = r.generation;
    try {
      const docker = await this.deps.docker(r.host);
      const stream = await docker.getEvents({
        filters: JSON.stringify({ type: ["container"] }),
      });
      if (!this.alive(r) || gen !== r.generation) {
        (stream as { destroy?: () => void }).destroy?.();
        return;
      }
      r.stream = stream;
      r.backoff = BACKOFF_START_MS;
      let buffer = "";
      let ended = false;
      const onEnd = (e?: unknown) => {
        if (ended || gen !== r.generation) return;
        ended = true;
        r.stream = undefined;
        this.markDown(r, e === undefined ? "Docker event stream closed" : messageOf(e));
        this.scheduleReconnect(r);
      };
      stream.on("data", (chunk: Buffer | string) => {
        if (gen !== r.generation) return;
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) this.onEventLine(r, line);
      });
      stream.on("error", onEnd);
      stream.on("end", () => onEnd());
      stream.on("close", () => onEnd());
      // A reconnection after an outage must resynchronise the list.
      if (r.state.status === "down") void this.refresh(r.host.id);
    } catch (e) {
      if (!this.alive(r) || gen !== r.generation) return;
      this.markDown(r, messageOf(e));
      this.scheduleReconnect(r);
    }
  }

  private markDown(r: Runtime, error: string): void {
    if (!this.alive(r)) return;
    r.state = {
      hostId: r.host.id,
      status: "down",
      error,
      running: 0,
      total: 0,
    };
    this.emitStates();
  }

  private scheduleReconnect(r: Runtime): void {
    if (!this.alive(r)) return;
    const delay = r.backoff;
    r.backoff = Math.min(r.backoff * 2, BACKOFF_MAX_MS);
    r.reconnect = setTimeout(() => {
      r.reconnect = undefined;
      void this.connectEvents(r);
    }, delay);
  }

  private onEventLine(r: Runtime, line: string): void {
    if (!line.trim()) return;
    let ev: { Action?: string };
    try {
      ev = JSON.parse(line) as { Action?: string };
    } catch {
      return;
    }
    const action = (ev.Action ?? "").split(":")[0]!.trim();
    if (!WATCHED_ACTIONS.has(action)) return;
    if (r.debounce) clearTimeout(r.debounce);
    r.debounce = setTimeout(() => {
      r.debounce = undefined;
      void this.refresh(r.host.id);
    }, DEBOUNCE_MS);
  }

  private abortStats(): void {
    for (const ac of this.statsAborts) ac.abort();
    this.statsAborts.clear();
  }

  /** One stats request, aborted after the call timeout: aborting closes its SSH channel. */
  private async statsOf(docker: DockerLike, id: string): Promise<ContainerStats> {
    const ac = new AbortController();
    this.statsAborts.add(ac);
    const t = setTimeout(() => ac.abort(), CALL_TIMEOUT_MS);
    // docker-modem passes `abortSignal` to the HTTP request; @types/dockerode does not declare it for stats.
    const opts = { stream: false as const, abortSignal: ac.signal };
    try {
      return toStats(id, await docker.getContainer(id).stats(opts));
    } finally {
      clearTimeout(t);
      this.statsAborts.delete(ac);
    }
  }

  private async pollStats(): Promise<void> {
    const hostId = this.selected;
    if (!this.running || hostId === null || this.statsBusy.has(hostId)) return;
    const r = this.runtimes.get(hostId);
    if (!r || r.state.status !== "up") return;
    const ids = r.containers.filter((c) => c.state === "running").map((c) => c.id);
    const batch = this.deps.docker(r.host).then((docker) =>
      settleLimited(ids, STATS_CONCURRENCY, async (id) => {
        // The rest of a batch is dropped once nobody will read it.
        if (!this.running || this.selected !== hostId) throw new Error("stats no longer wanted");
        return this.statsOf(docker, id);
      }),
    );
    // Each request is bounded by its own timeout, so the batch always settles and frees the host.
    const settled = batch.then(
      () => undefined,
      () => undefined,
    );
    this.statsBusy.set(hostId, settled);
    void settled.then(() => {
      if (this.statsBusy.get(hostId) === settled) this.statsBusy.delete(hostId);
    });
    try {
      const results = await batch;
      if (!this.running || this.selected !== hostId) return;
      const out = results.flatMap((x) => (x.status === "fulfilled" ? [x.value] : [])) as ContainerStats[];
      this.deps.emit(IPC.evStats, hostId, out);
    } catch {
      // Host errors surface through the list and event paths.
    }
  }
}
