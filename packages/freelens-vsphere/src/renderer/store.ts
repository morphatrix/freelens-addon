import { action, computed, observable, observableRef, reaction, runInAction } from "mobx";
import { ACTION_PRIVILEGE, CONSOLE_DETACHED, CONSOLE_HOST_CHANGED, CONSOLE_PRIVILEGE, IPC } from "../common/types";
import { errorMessage } from "./format";

import type { SearchEntry, SearchResult } from "../common/search";
import type {
  HostAction,
  HostConfig,
  HostState,
  Privileges,
  TreeNode,
  VmAction,
  VsKind,
  VsObject,
  VsTask,
} from "../common/types";

type HostId = string;

export type Disposer = () => void;
export type TypeFilter = "all" | "vm" | "host" | "datastore" | "network";

/** A noVNC console in the bottom panel; gen changes when an ended tab is opened again, which starts a new session. */
export interface ConsoleTab {
  key: string;
  hostId: string;
  vmId: string;
  vmName: string;
  title: string;
  gen: number;
}

/** The part of `Renderer.Ipc` the store uses, so that tests pass a fake. */
export interface IpcLike {
  invoke(channel: string, ...args: any[]): Promise<any>;
  listen(channel: string, listener: (event: unknown, ...args: any[]) => any): Disposer;
}

/** Kinds listed in the table, in this order. */
const TABLE_KINDS: Partial<Record<VsKind, number>> = { host: 0, vm: 1, datastore: 2, network: 3 };
/** Kinds that have actions, hence privileges to check. */
const ACTION_KINDS = new Set<VsKind>(["vm", "host"]);
const MAX_TASKS = 50;
const MAX_PRIVILEGE_IDS = 1000;
const PRIVILEGE_DELAY_MS = 300;

const byQueuedDesc = (a: VsTask, b: VsTask) => (a.queued < b.queued ? 1 : a.queued > b.queued ? -1 : 0);

/** State of the vSphere page, fed by main. The password never reaches it. */
export class VsphereStore {
  @observable accessor hosts: HostConfig[] = [];
  @observable accessor states: Map<HostId, HostState> = new Map();
  @observable accessor selectedHostId: HostId | null = null;
  @observableRef accessor objects: VsObject[] = [];
  @observableRef accessor tree: TreeNode[] = [];
  @observableRef accessor tasks: VsTask[] = [];
  @observable accessor selectedId: string | null = null;
  @observable accessor selectedTreeId: string | null = null;
  @observable accessor filter = "";
  @observable accessor typeFilter: TypeFilter = "all";
  @observableRef accessor privileges: Privileges = {};
  @observable accessor hostsLoaded = false;
  @observable accessor loadError: string | null = null;
  @observable accessor watchError: string | null = null;
  /** Object to select once the inventory of its host arrives (opened from the search field). */
  @observable accessor pendingOpen: { hostId: HostId; id: string } | null = null;
  /** Console tabs of every vCenter, kept when another one is selected. */
  @observableRef accessor consoleTabs: ConsoleTab[] = [];
  /** Active tab of the bottom panel: "tasks", "events" or the key of a console tab. */
  @observable accessor panelTab = "tasks";
  /** Keys of console tabs whose session ended on its own. */
  private endedConsoles = new Set<string>();

  private ipc?: IpcLike;

  @computed get byId(): Map<string, VsObject> {
    return new Map(this.objects.map((o) => [o.id, o]));
  }

  /** Parent node of every tree node, and the tree nodes by id. */
  @computed private get treeIndex(): { parent: Map<string, TreeNode>; nodes: Map<string, TreeNode> } {
    const parent = new Map<string, TreeNode>();
    const nodes = new Map<string, TreeNode>();
    const walk = (list: TreeNode[], up: TreeNode | undefined) => {
      for (const n of list) {
        nodes.set(n.id, n);
        if (up) parent.set(n.id, up);
        walk(n.children, n);
      }
    };
    walk(this.tree, undefined);
    return { parent, nodes };
  }

  /** Name of the node above the object in the tree; a Stockages or Réseaux group stands for its datacenter. */
  locationOf(id: string): string {
    const { parent } = this.treeIndex;
    let p = parent.get(id);
    if (p && (p.kind === "storageGroup" || p.kind === "networkGroup")) p = parent.get(p.id);
    return p?.name ?? "";
  }

  /** Objects of a kind in the datacenter holding the object, by name; empty when it is not in the tree. */
  private ofKindInDatacenter(id: string, kind: VsObject["kind"]): VsObject[] {
    const { parent, nodes } = this.treeIndex;
    let n = nodes.get(id);
    while (n && parent.has(n.id)) n = parent.get(n.id);
    const out: VsObject[] = [];
    const walk = (node: TreeNode) => {
      const o = this.byId.get(node.id);
      if (o?.kind === kind) out.push(o);
      for (const c of node.children) walk(c);
    };
    if (n) walk(n);
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  /** Datacenter holding the object (or being it) and the id of its VM folder, where a VM is created; undefined outside a datacenter. */
  datacenterOf(id: string | null): { id: string; name: string; vmFolder: string | undefined } | undefined {
    if (id === null) return undefined;
    const { parent, nodes } = this.treeIndex;
    let n = nodes.get(id);
    while (n && parent.has(n.id)) n = parent.get(n.id);
    const dc = n ? this.byId.get(n.id) : undefined;
    if (dc?.kind !== "datacenter") return undefined;
    const folder = this.objects.find((o) => o.kind === "folder" && o.parent === dc.id && /^group-v\d+$/.test(o.id));
    return { id: dc.id, name: dc.name, vmFolder: folder?.id };
  }

  /** Datacenter where the next VM is created: the one of the selected tree node, else of the selected object. */
  @computed get createTarget(): { id: string; name: string; vmFolder: string | undefined } | undefined {
    return this.datacenterOf(this.selectedTreeId ?? this.selectedId);
  }

  /** Networks and distributed portgroups of the datacenter holding the object, by name; empty when it is not in the tree. */
  networksOf(id: string): VsObject[] {
    // Heuristic: the inventory does not carry config.uplink (unmeasured, a fault would cost the whole inventory);
    // vCenter names the uplink portgroup of a switch "<switch>-DVUplinks-<n>" by default.
    return this.ofKindInDatacenter(id, "network").filter(
      (n) => !(n.netKind === "distributed" && /-DVUplinks-\d+$/.test(n.name)),
    );
  }

  /** Connected hosts out of maintenance in the datacenter holding the object, by name: targets of a clone or migration. */
  hostsOf(id: string): VsObject[] {
    return this.ofKindInDatacenter(id, "host").filter((h) => h.connectionState === "connected" && !h.maintenance);
  }

  /** Accessible datastores of the datacenter holding the object, by name. */
  datastoresOf(id: string): VsObject[] {
    return this.ofKindInDatacenter(id, "datastore").filter((d) => d.accessible !== false);
  }

  /** Ids under the selected tree node, itself included, plus the VMs its hosts run; null without a selection. */
  @computed get subtreeIds(): Set<string> | null {
    if (this.selectedTreeId === null) return null;
    const root = this.treeIndex.nodes.get(this.selectedTreeId);
    const ids = new Set<string>();
    if (!root) return ids;
    const walk = (n: TreeNode) => {
      ids.add(n.id);
      for (const c of n.children) walk(c);
    };
    walk(root);
    for (const o of this.objects) if (o.kind === "vm" && o.host !== undefined && ids.has(o.host)) ids.add(o.id);
    return ids;
  }

  @computed get visibleObjects(): VsObject[] {
    const needle = this.filter.trim().toLowerCase();
    const sub = this.subtreeIds;
    return this.objects
      .filter((o) => TABLE_KINDS[o.kind] !== undefined)
      .filter((o) => this.typeFilter === "all" || o.kind === this.typeFilter)
      .filter((o) => sub === null || sub.has(o.id))
      .filter(
        (o) =>
          !needle ||
          o.name.toLowerCase().includes(needle) ||
          this.locationOf(o.id).toLowerCase().includes(needle) ||
          (o.ip?.toLowerCase().includes(needle) ?? false),
      )
      .sort(
        (a, b) =>
          (TABLE_KINDS[a.kind] ?? 9) - (TABLE_KINDS[b.kind] ?? 9) ||
          a.name.localeCompare(b.name, undefined, { numeric: true }),
      );
  }

  /** Ids whose privileges the page needs: the selected object, then the visible rows that have actions. */
  @computed get privilegeKey(): string {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (o: VsObject | undefined) => {
      if (o && ACTION_KINDS.has(o.kind) && !seen.has(o.id) && ids.length < MAX_PRIVILEGE_IDS) {
        seen.add(o.id);
        ids.push(o.id);
      }
    };
    add(this.selectedObject);
    for (const o of this.visibleObjects) add(o);
    // The VM folder of the datacenter carries the creation privilege.
    const folder = this.createTarget?.vmFolder;
    if (folder !== undefined && !seen.has(folder) && ids.length < MAX_PRIVILEGE_IDS) ids.push(folder);
    return ids.join(",");
  }

  get selectedHost(): HostConfig | undefined {
    return this.hosts.find((h) => h.id === this.selectedHostId);
  }

  get selectedObject(): VsObject | undefined {
    return this.selectedId === null ? undefined : this.byId.get(this.selectedId);
  }

  /** The privilege the user lacks for the action, or undefined when granted or not known yet. */
  missingPrivilege(id: string, act: VmAction | HostAction): string | undefined {
    const priv = ACTION_PRIVILEGE[act];
    return this.privileges[id]?.[priv] === false ? priv : undefined;
  }

  /** The privilege id given, when it is known to be refused on the object; undefined when granted or not known yet. */
  missingPrivilegeId(id: string, priv: string): string | undefined {
    return this.privileges[id]?.[priv] === false ? priv : undefined;
  }

  /** Why the console of the VM is not offered: off, or privilege refused; undefined when offered. */
  consoleUnavailable(vm: VsObject): string | undefined {
    if (vm.powerState !== "poweredOn") return "VM éteinte";
    if (this.privileges[vm.id]?.[CONSOLE_PRIVILEGE] === false) return `droit manquant : ${CONSOLE_PRIVILEGE}`;
    return undefined;
  }

  /** Opens the console tab of the VM, or activates it; one whose session ended starts a new one. */
  @action openConsole(hostId: HostId, vm: Pick<VsObject, "id" | "name">): void {
    const key = `${hostId}/${vm.id}`;
    const restart = this.endedConsoles.delete(key);
    if (!this.consoleTabs.some((t) => t.key === key)) {
      this.consoleTabs = [
        ...this.consoleTabs,
        { key, hostId, vmId: vm.id, vmName: vm.name, title: `Console : ${vm.name}`, gen: 0 },
      ];
    } else if (restart) {
      this.consoleTabs = this.consoleTabs.map((t) => (t.key === key ? { ...t, gen: t.gen + 1 } : t));
    }
    this.panelTab = key;
  }

  /** Closing the tab unmounts its view, which stops the session. */
  @action closeConsole(key: string): void {
    const idx = this.consoleTabs.findIndex((t) => t.key === key);
    if (idx < 0) return;
    const rest = this.consoleTabs.filter((t) => t.key !== key);
    this.endedConsoles.delete(key);
    this.consoleTabs = rest;
    if (this.panelTab === key) this.panelTab = (rest[idx] ?? rest[idx - 1])?.key ?? "tasks";
  }

  /** The session of the tab ended; a tab whose vCenter was deleted or modified has nothing left to show. */
  @action consoleEnded(key: string, reason: string | null): void {
    if (!this.consoleTabs.some((t) => t.key === key)) return;
    if (reason === CONSOLE_HOST_CHANGED || reason === CONSOLE_DETACHED) this.closeConsole(key);
    else this.endedConsoles.add(key);
  }

  @action setPanelTab(tab: string): void {
    this.panelTab = tab;
  }

  poweredOnVmsOf(hostId: string): number {
    return this.objects.filter((o) => o.kind === "vm" && o.host === hostId && o.powerState === "poweredOn").length;
  }

  /** Whether the host belongs to a cluster, where DRS may move its VMs away. */
  inCluster(hostId: string): boolean {
    const parent = this.byId.get(hostId)?.parent;
    return parent !== undefined && this.byId.get(parent)?.kind === "cluster";
  }

  attach(ipc: IpcLike): Disposer {
    this.ipc = ipc;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disposers = [
      ipc.listen(IPC.evHostsState, (_e, states: HostState[]) => this.setStates(states)),
      ipc.listen(IPC.evInventory, (_e, hostId: HostId, objs: VsObject[], tree: TreeNode[]) =>
        this.setInventory(hostId, objs, tree),
      ),
      ipc.listen(IPC.evTasks, (_e, hostId: HostId, list: VsTask[]) => this.setTasks(hostId, list)),
      // One call for all the ids, once they stay the same for 300 ms; never one per row.
      reaction(
        () => [this.selectedHostId, this.privilegeKey] as const,
        ([hostId, key]) => {
          if (timer) clearTimeout(timer);
          timer = undefined;
          if (hostId === null || key === "") return;
          timer = setTimeout(() => {
            timer = undefined;
            this.loadPrivileges(ipc, hostId, key.split(","));
          }, PRIVILEGE_DELAY_MS);
        },
      ),
      () => {
        if (timer) clearTimeout(timer);
      },
    ];
    this.reloadHosts().catch(() => undefined);
    return () => {
      for (const dispose of disposers) dispose();
      if (this.ipc === ipc) this.ipc = undefined;
    };
  }

  private loadPrivileges(ipc: IpcLike, hostId: HostId, ids: string[]): void {
    ipc
      .invoke(IPC.privileges, hostId, ids)
      .then((got: Privileges) =>
        runInAction(() => {
          if (this.ipc !== ipc || this.selectedHostId !== hostId) return;
          this.privileges = { ...this.privileges, ...got };
        }),
      )
      // Unknown privileges leave the actions offered; main still refuses what is not granted.
      .catch(() => undefined);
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
      const known = new Set(hosts.map((h) => h.id));
      for (const t of this.consoleTabs) if (!known.has(t.hostId)) this.closeConsole(t.key);
      this.loadError = null;
      this.setStates(states);
      if (this.selectedHostId === null || !hosts.some((h) => h.id === this.selectedHostId)) {
        this.select(hosts[0]?.id ?? null);
      }
    });
  }

  /**
   * Main polls the selected vCenter every 5 s; whatever was shown for the previous one is dropped. Selecting the
   * vCenter already selected changes nothing.
   */
  @action select(id: HostId | null): void {
    if (id === this.selectedHostId) return;
    this.selectedHostId = id;
    this.pendingOpen = null;
    this.objects = [];
    this.tree = [];
    this.tasks = [];
    this.privileges = {};
    this.selectedId = null;
    this.selectedTreeId = null;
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
    await Promise.all([this.selectedHostId !== null ? ipc.invoke(IPC.watchRefresh) : undefined, this.reloadHosts()]);
  }

  @action selectObject(id: string | null): void {
    this.selectedId = id;
  }

  async searchVms(query: string): Promise<SearchResult> {
    if (!this.ipc) return { hits: [], total: 0, hosts: [] };
    return await this.ipc.invoke(IPC.vmSearch, query);
  }

  /** Selects the hit, switching vCenter first when needed; the object is picked once that inventory arrives. */
  @action openSearchHit(hit: SearchEntry): void {
    if (!this.hosts.some((h) => h.id === hit.hostId)) return;
    this.filter = "";
    this.typeFilter = "all";
    this.selectedTreeId = null;
    if (hit.hostId === this.selectedHostId) {
      if (this.byId.has(hit.id)) {
        this.pendingOpen = null;
        this.selectedId = hit.id;
      } else {
        this.pendingOpen = { hostId: hit.hostId, id: hit.id };
      }
      return;
    }
    this.select(hit.hostId);
    this.pendingOpen = { hostId: hit.hostId, id: hit.id };
  }

  @action selectTreeNode(id: string | null): void {
    this.selectedTreeId = id;
  }

  @action setFilter(filter: string): void {
    this.filter = filter;
  }

  @action setTypeFilter(t: TypeFilter): void {
    this.typeFilter = t;
  }

  /**
   * Runs the action on the given vCenter: the caller passes the host of the object it confirmed, never the one
   * selected when the call is made. Resolves to the task key (null for the guest operations, which have no task);
   * rejects with main's message.
   */
  async vmAction(hostId: HostId, vmId: string, act: VmAction): Promise<string | null> {
    if (!this.ipc) throw new Error("aucun vCenter");
    return await this.ipc.invoke(IPC.vmAction, hostId, vmId, act);
  }

  async hostAction(hostId: HostId, hostRef: string, act: HostAction): Promise<string> {
    if (!this.ipc) throw new Error("aucun vCenter");
    return await this.ipc.invoke(IPC.hostAction, hostId, hostRef, act);
  }

  /** Lets main try the stored password again after an auth failure. */
  async unblock(hostId: HostId): Promise<void> {
    if (!this.ipc) return;
    await this.ipc.invoke(IPC.hostsUnblock, hostId);
    if (hostId === this.selectedHostId) runInAction(() => (this.privileges = {}));
  }

  async deleteHost(id: HostId): Promise<void> {
    if (!this.ipc) return;
    await this.ipc.invoke(IPC.hostsDelete, id);
    await this.reloadHosts();
  }

  /** Merges a task read on its own (task detail) into the list. */
  @action mergeTask(t: VsTask): void {
    this.tasks = this.tasks.map((cur) => (cur.key === t.key ? t : cur));
  }

  @action private setStates(states: HostState[]): void {
    this.states.clear();
    for (const s of states) this.states.set(s.hostId, s);
  }

  // A late answer of a host that is no longer selected must not overwrite the display.
  @action private setInventory(hostId: HostId, objs: VsObject[], tree: TreeNode[]): void {
    if (hostId !== this.selectedHostId) return;
    this.objects = objs;
    this.tree = tree;
    const pending = this.pendingOpen;
    if (pending !== null && pending.hostId === hostId) {
      this.pendingOpen = null;
      if (this.byId.has(pending.id)) this.selectedId = pending.id;
    }
    if (this.selectedId !== null && !this.byId.has(this.selectedId)) this.selectedId = null;
    if (this.selectedTreeId !== null && !this.treeIndex.nodes.has(this.selectedTreeId)) this.selectedTreeId = null;
  }

  @action private setTasks(hostId: HostId, list: VsTask[]): void {
    if (hostId !== this.selectedHostId) return;
    const merged = new Map(this.tasks.map((t) => [t.key, t]));
    for (const t of list) merged.set(t.key, t);
    this.tasks = [...merged.values()].sort(byQueuedDesc).slice(0, MAX_TASKS);
  }
}
