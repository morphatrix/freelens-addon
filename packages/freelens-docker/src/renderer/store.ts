import { action, computed, observable, runInAction } from "mobx";
import { IPC } from "../common/types";
import { errorMessage } from "./format";

import type { ContainerAction, ContainerStats, ContainerSummary, HostConfig, HostId, HostState } from "../common/types";

export type Disposer = () => void;

/** The part of `Renderer.Ipc` the store uses, so that tests pass a fake. */
export interface IpcLike {
  invoke(channel: string, ...args: any[]): Promise<any>;
  listen(channel: string, listener: (event: unknown, ...args: any[]) => any): Disposer;
}

/**
 * State of the Docker page, fed by main: hosts and their states, the containers of every host,
 * and the stats of the selected host. Never sent over IPC.
 */
export class DockerStore {
  @observable accessor hosts: HostConfig[] = [];
  @observable accessor states: Map<HostId, HostState> = new Map();
  @observable accessor containers: Map<HostId, ContainerSummary[]> = new Map();
  @observable accessor stats: Map<HostId, Map<string, ContainerStats>> = new Map();
  @observable accessor selected: HostId | null = null;
  @observable accessor filter = "";
  /** False until the first host list arrives, so the page does not flash its empty state. */
  @observable accessor hostsLoaded = false;
  /** Why the last host list failed; null once one succeeds. */
  @observable accessor loadError: string | null = null;
  /** Why main could not watch or list the selected host; null on the next selection. */
  @observable accessor watchError: string | null = null;

  private ipc?: IpcLike;

  @computed get visibleContainers(): ContainerSummary[] {
    if (this.selected === null) return [];
    const list = this.containers.get(this.selected) ?? [];
    const needle = this.filter.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((c) => c.name.toLowerCase().includes(needle) || c.image.toLowerCase().includes(needle));
  }

  get selectedHost(): HostConfig | undefined {
    return this.hosts.find((h) => h.id === this.selected);
  }

  /** Follows main's events and loads the hosts with their current states. */
  attach(ipc: IpcLike): Disposer {
    this.ipc = ipc;
    const disposers = [
      ipc.listen(IPC.evHostsState, (_e, states: HostState[]) => this.setStates(states)),
      ipc.listen(IPC.evContainers, (_e, hostId: HostId, list: ContainerSummary[]) => this.setContainers(hostId, list)),
      ipc.listen(IPC.evStats, (_e, hostId: HostId, list: ContainerStats[]) => this.setStats(hostId, list)),
    ];
    // reloadHosts records its failure in loadError, which the page shows.
    this.reloadHosts().catch(() => undefined);
    return () => {
      for (const dispose of disposers) dispose();
      if (this.ipc === ipc) this.ipc = undefined;
    };
  }

  /**
   * Reads the hosts and their states again; keeps the selection when the host still exists.
   * A failure is kept in `loadError` and rethrown. Nothing changes once the store is detached.
   */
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
      const ids = new Set(hosts.map((h) => h.id));
      for (const id of [...this.containers.keys()]) if (!ids.has(id)) this.containers.delete(id);
      if (this.selected === null || !ids.has(this.selected)) this.select(hosts[0]?.id ?? null);
    });
  }

  /** Watches the stats of `id` only (main polls the selected host), and lists it at once. */
  @action select(id: HostId | null): void {
    this.selected = id;
    this.stats.clear();
    this.watchError = null;
    const ipc = this.ipc;
    if (!ipc) return;
    const failed = (e: unknown) =>
      runInAction(() => {
        if (this.ipc === ipc && this.selected === id) this.watchError = errorMessage(e);
      });
    ipc.invoke(IPC.watchSelect, id).catch(failed);
    if (id !== null) ipc.invoke(IPC.watchRefresh, id).catch(failed);
  }

  /** Lists the selected host again and reloads the hosts. */
  async refresh(): Promise<void> {
    const ipc = this.ipc;
    if (!ipc) return;
    await Promise.all([
      this.selected !== null ? ipc.invoke(IPC.watchRefresh, this.selected) : undefined,
      this.reloadHosts(),
    ]);
  }

  @action setFilter(filter: string): void {
    this.filter = filter;
  }

  /** Rejects with main's error, such as `container not found: <id>`. */
  async containerAction(containerId: string, act: ContainerAction): Promise<void> {
    if (!this.ipc || this.selected === null) return;
    await this.ipc.invoke(IPC.containersAction, this.selected, containerId, act);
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

  @action private setContainers(hostId: HostId, list: ContainerSummary[]): void {
    this.containers.set(hostId, list);
  }

  @action private setStats(hostId: HostId, list: ContainerStats[]): void {
    // A late sample of a host that is no longer selected.
    if (hostId !== this.selected) return;
    this.stats.set(hostId, new Map(list.map((s) => [s.id, s])));
  }
}
