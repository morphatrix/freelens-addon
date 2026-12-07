import { action, computed, observable, runInAction } from "mobx";
import { IPC } from "../common/types";
import { errorMessage } from "./format";

import type { SearchEntry, SearchResult } from "../common/search";
import type { GuestAction, HostConfig, HostState, PveResource, PveTask, ResourceType } from "../common/types";

type HostId = string;

export type Disposer = () => void;
export type TypeFilter = "all" | ResourceType;

/** The part of `Renderer.Ipc` the store uses, so that tests pass a fake. */
export interface IpcLike {
  invoke(channel: string, ...args: any[]): Promise<any>;
  listen(channel: string, listener: (event: unknown, ...args: any[]) => any): Disposer;
}

const TYPE_ORDER: Record<ResourceType, number> = { node: 0, qemu: 1, lxc: 2, storage: 3 };
const MAX_TASKS = 50;

/** State of the Proxmox page, fed by main. The token secret never reaches it. */
export class ProxmoxStore {
  @observable accessor hosts: HostConfig[] = [];
  @observable accessor states: Map<HostId, HostState> = new Map();
  @observable accessor selectedHostId: HostId | null = null;
  @observable accessor resources: PveResource[] = [];
  @observable accessor tasks: PveTask[] = [];
  @observable accessor selectedResourceId: string | null = null;
  @observable accessor filter = "";
  @observable accessor typeFilter: TypeFilter = "all";
  @observable accessor hostsLoaded = false;
  @observable accessor loadError: string | null = null;
  @observable accessor watchError: string | null = null;
  /** Resource to select once the list of its host arrives (opened from the search field). */
  @observable accessor pendingOpen: { hostId: HostId; id: string } | null = null;

  private ipc?: IpcLike;

  @computed get visibleResources(): PveResource[] {
    const needle = this.filter.trim().toLowerCase();
    return this.resources
      .filter((r) => this.typeFilter === "all" || r.type === this.typeFilter)
      .filter(
        (r) =>
          !needle ||
          r.name.toLowerCase().includes(needle) ||
          r.node.toLowerCase().includes(needle) ||
          (r.vmid !== undefined && String(r.vmid).includes(needle)),
      )
      .sort(
        (a, b) =>
          TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || (a.vmid ?? 0) - (b.vmid ?? 0) || a.name.localeCompare(b.name),
      );
  }

  get selectedHost(): HostConfig | undefined {
    return this.hosts.find((h) => h.id === this.selectedHostId);
  }

  get selectedResource(): PveResource | undefined {
    return this.resources.find((r) => r.id === this.selectedResourceId);
  }

  attach(ipc: IpcLike): Disposer {
    this.ipc = ipc;
    const disposers = [
      ipc.listen(IPC.evHostsState, (_e, states: HostState[]) => this.setStates(states)),
      ipc.listen(IPC.evResources, (_e, hostId: HostId, list: PveResource[]) => this.setResources(hostId, list)),
      ipc.listen(IPC.evTasks, (_e, hostId: HostId, list: PveTask[]) => this.setTasks(hostId, list)),
    ];
    this.reloadHosts().catch(() => undefined);
    return () => {
      for (const dispose of disposers) dispose();
      if (this.ipc === ipc) this.ipc = undefined;
    };
  }

  async reloadHosts(): Promise<void> {
    const ipc = this.ipc;
    if (!ipc) return;
    let hosts: HostConfig[];
    let states: HostState[];
    try {
      [hosts, states] = await Promise.all([ipc.invoke(IPC.hostsList), ipc.invoke(IPC.hostsStates)]);
    } catch (e) {
      if (this.ipc === ipc) runInAction(() => (this.loadError = errorMessage(e)));
      throw e;
    }
    if (this.ipc !== ipc) return;
    runInAction(() => {
      this.hosts = hosts;
      this.hostsLoaded = true;
      this.loadError = null;
      this.setStates(states);
      if (this.selectedHostId === null || !hosts.some((h) => h.id === this.selectedHostId)) {
        this.select(hosts[0]?.id ?? null);
      }
    });
  }

  /** Main polls the selected host only; whatever was shown for the previous one is dropped. */
  @action select(id: HostId | null): void {
    this.selectedHostId = id;
    this.pendingOpen = null;
    this.resources = [];
    this.tasks = [];
    this.selectedResourceId = null;
    this.watchError = null;
    const ipc = this.ipc;
    if (!ipc) return;
    const failed = (e: unknown) =>
      runInAction(() => {
        if (this.ipc === ipc && this.selectedHostId === id) this.watchError = errorMessage(e);
      });
    ipc.invoke(IPC.watchSelect, id).catch(failed);
  }

  async refresh(): Promise<void> {
    const ipc = this.ipc;
    if (!ipc) return;
    await Promise.all([
      this.selectedHostId !== null ? ipc.invoke(IPC.watchRefresh, this.selectedHostId) : undefined,
      this.reloadHosts(),
    ]);
  }

  @action selectResource(id: string | null): void {
    this.selectedResourceId = id;
  }

  async searchVms(query: string): Promise<SearchResult> {
    if (!this.ipc) return { hits: [], total: 0, hosts: [] };
    return await this.ipc.invoke(IPC.vmSearch, query);
  }

  /** Selects the hit, switching host first when needed; the resource is picked once that host's list arrives. */
  @action openSearchHit(hit: SearchEntry): void {
    if (!this.hosts.some((h) => h.id === hit.hostId)) return;
    this.filter = "";
    this.typeFilter = "all";
    if (hit.hostId === this.selectedHostId) {
      if (this.resources.some((r) => r.id === hit.id)) {
        this.pendingOpen = null;
        this.selectedResourceId = hit.id;
      } else {
        this.pendingOpen = { hostId: hit.hostId, id: hit.id };
      }
      return;
    }
    this.select(hit.hostId);
    this.pendingOpen = { hostId: hit.hostId, id: hit.id };
  }

  @action setFilter(filter: string): void {
    this.filter = filter;
  }

  @action setTypeFilter(t: TypeFilter): void {
    this.typeFilter = t;
  }

  /** Resolves to the UPID of the task, rejects with main's message. */
  async guestAction(r: PveResource, act: GuestAction): Promise<string> {
    if (!this.ipc || this.selectedHostId === null || r.vmid === undefined) throw new Error("aucune ressource");
    return await this.ipc.invoke(IPC.guestAction, this.selectedHostId, r.node, r.type, r.vmid, act);
  }

  async deleteHost(id: HostId): Promise<void> {
    if (!this.ipc) return;
    await this.ipc.invoke(IPC.hostsDelete, id);
    await this.reloadHosts();
  }

  @action private setStates(states: HostState[]): void {
    this.states.clear();
    for (const s of states) this.states.set(s.hostId, s);
  }

  // A late answer of a host that is no longer selected must not overwrite the display.
  @action private setResources(hostId: HostId, list: PveResource[]): void {
    if (hostId !== this.selectedHostId) return;
    this.resources = list;
    const pending = this.pendingOpen;
    if (pending !== null && pending.hostId === hostId) {
      this.pendingOpen = null;
      if (list.some((r) => r.id === pending.id)) this.selectedResourceId = pending.id;
    }
    if (this.selectedResourceId !== null && !list.some((r) => r.id === this.selectedResourceId)) {
      this.selectedResourceId = null;
    }
  }

  @action private setTasks(hostId: HostId, list: PveTask[]): void {
    if (hostId !== this.selectedHostId) return;
    this.tasks = [...list].sort((a, b) => b.starttime - a.starttime).slice(0, MAX_TASKS);
  }
}
