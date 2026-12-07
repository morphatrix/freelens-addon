import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { PROXMOX_MARK_SVG, svgDataUri } from "../../common/logo";
import { AdminPage } from "../components/admin/admin-page";
import { ConsolePanel } from "../components/console-panel";
import { CreateCtWizard } from "../components/create-ct-wizard";
import { CreateVmWizard } from "../components/create-vm-wizard";
import { HostForm } from "../components/host-form";
import { HostList, ViaNode } from "../components/host-list";
import { JobsPanel } from "../components/jobs-panel";
import { ResourceDetails } from "../components/resource-details";
import { ResourceTable } from "../components/resource-table";
import { TasksPanel } from "../components/tasks-panel";
import { VmSearch } from "../components/vm-search";
import { VncView } from "../components/vnc-view";
import { errorMessage } from "../format";
import { ProxmoxStore } from "../store";

import type { HostConfig, PveResource } from "../../common/types";
import type { ConsoleTab } from "../components/console-panel";
import type { TaskTarget } from "../components/tasks-panel";
import type { IpcLike, TypeFilter } from "../store";

const { Button, Icon, Notifications, SearchInput, Spinner } = Renderer.Component;

/** Below this width the table scrolls sideways instead of squeezing its columns. */
const TABLE_MIN_WIDTH = 820;

/**
 * Opens a drawer from a button. The Freelens drawer closes on any window click
 * outside of it unless the click is default-prevented; without that, the click
 * that opens it would close it at once.
 */
function openWith(set: (open: boolean) => void) {
  return (e?: { preventDefault(): void }) => {
    e?.preventDefault();
    set(true);
  };
}

export interface ProxmoxPageProps {
  ipc: IpcLike;
}

interface HostFormTarget {
  key: number;
  host?: HostConfig;
}

const TYPE_FILTERS: [TypeFilter, string][] = [
  ["all", "Tous"],
  ["qemu", "VM"],
  ["lxc", "CT"],
  ["node", "Nœuds"],
  ["storage", "Stockages"],
];

export const ProxmoxPage = observer(({ ipc }: ProxmoxPageProps) => {
  const [store] = useState(() => new ProxmoxStore());
  const [hostForm, setHostForm] = useState<HostFormTarget | null>(null);
  const [task, setTask] = useState<TaskTarget | null>(null);
  const [tabs, setTabs] = useState<ConsoleTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [creating, setCreating] = useState<"vm" | "ct" | null>(null);

  useEffect(() => {
    const dispose = store.attach(ipc);
    return () => {
      store.select(null);
      dispose();
    };
  }, [store, ipc]);

  // A task log opened on a host does not follow the selection to another one.
  useEffect(() => setTask(null), [store.selectedHostId]);
  // Same for the scheduled jobs panel.
  useEffect(() => setJobsOpen(false), [store.selectedHostId]);
  useEffect(() => setAdminOpen(false), [store.selectedHostId]);
  useEffect(() => setCreating(null), [store.selectedHostId]);

  // Keys of tabs whose session ended on its own: opening them again starts a new session.
  const endedRef = useRef(new Set<string>());

  // A tab whose host was deleted has nothing left to show: main ended its session already.
  const hostIds = store.hostsLoaded ? store.hosts.map((h) => h.id).join("\n") : null;
  useEffect(() => {
    if (hostIds === null) return;
    const known = new Set(hostIds.split("\n"));
    setTabs((cur) => {
      const kept = cur.filter((t) => known.has(t.hostId));
      if (kept.length === cur.length) return cur;
      for (const t of cur) if (!known.has(t.hostId)) endedRef.current.delete(t.key);
      return kept;
    });
  }, [hostIds]);

  const current =
    activeTab !== null && tabs.some((t) => t.key === activeTab) ? activeTab : (tabs[tabs.length - 1]?.key ?? null);
  const onTabEnd = (key: string) => void endedRef.current.add(key);

  /** Opens the tab, or restarts it when its session ended. */
  const openTab = (tab: ConsoleTab) => {
    const restart = endedRef.current.delete(tab.key);
    setTabs((cur) =>
      cur.some((t) => t.key === tab.key)
        ? restart
          ? cur.map((t) => (t.key === tab.key ? { ...t, gen: t.gen + 1 } : t))
          : cur
        : [...cur, tab],
    );
    setActiveTab(tab.key);
  };

  const closeTab = (key: string) => {
    const idx = tabs.findIndex((t) => t.key === key);
    // Already closed (main ended the console as it detached): nothing to do.
    if (idx < 0) return;
    const rest = tabs.filter((t) => t.key !== key);
    endedRef.current.delete(key);
    setTabs(rest);
    if (current === key) setActiveTab((rest[idx] ?? rest[idx - 1])?.key ?? null);
  };

  const openShell = (r: PveResource) => {
    if (!host) return;
    const key = `term:${host.id}:${r.node}`;
    openTab({ key, hostId: host.id, node: r.node, title: `Shell ${r.node} (${host.name})`, kind: "term", gen: 0 });
  };

  const openConsole = (r: PveResource) => {
    if (!host || (r.type !== "qemu" && r.type !== "lxc") || r.vmid === undefined) return;
    const vmid = r.vmid;
    const vmKind = r.type;
    const key = `vnc:${host.id}:${r.node}:${vmKind}:${vmid}`;
    openTab({ key, hostId: host.id, node: r.node, title: `${r.name} (${vmid})`, kind: "vnc", vmKind, vmid, gen: 0 });
  };

  const openHostForm = (host?: HostConfig) => setHostForm({ key: Date.now(), ...(host ? { host } : {}) });

  const onHostSaved = async (saved: HostConfig) => {
    setHostForm(null);
    await store.reloadHosts().catch(() => undefined);
    if (store.hosts.some((h) => h.id === saved.id)) store.select(saved.id);
  };

  const hostFormDialog = hostForm && (
    <HostForm
      key={hostForm.key}
      ipc={ipc}
      host={hostForm.host}
      onClose={() => setHostForm(null)}
      onSaved={(saved) => void onHostSaved(saved)}
    />
  );

  const root = { width: "100%", height: "100%", zIndex: 1, display: "flex" } as const;
  const centered = {
    ...root,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  } as const;

  if (!store.hostsLoaded) {
    const error = store.loadError;
    return (
      <div style={centered}>
        {error === null ? (
          <Spinner center />
        ) : (
          <>
            <p style={{ color: "var(--colorError)" }}>Impossible de lire les hôtes : {error}</p>
            <Button primary label="Réessayer" onClick={() => store.reloadHosts().catch(() => undefined)} />
          </>
        )}
      </div>
    );
  }

  if (store.hosts.length === 0) {
    return (
      <div style={centered}>
        <img src={svgDataUri(PROXMOX_MARK_SVG)} width={32} height={32} alt="" />
        <p>Aucun hôte Proxmox</p>
        <Button primary label="Ajouter" onClick={() => openHostForm()} />
        {hostFormDialog}
      </div>
    );
  }

  const host = store.selectedHost;
  const state = host ? store.states.get(host.id) : undefined;
  // Creation node: the node of the selected resource, else the only node, else asked in the wizard.
  const nodes = store.resources.filter((r) => r.type === "node" && r.status === "online").map((r) => r.node);
  const selectedNode = store.selectedResource?.node;
  const createNode =
    selectedNode !== undefined && nodes.includes(selectedNode)
      ? selectedNode
      : nodes.length === 1
        ? nodes[0]
        : undefined;
  const createProps = host && {
    ipc,
    hostId: host.id,
    nodes,
    defaultNode: createNode,
    onClose: () => setCreating(null),
    onTask: (upid: string, node: string) => setTask({ hostId: host.id, node, upid }),
  };

  return (
    <div style={root}>
      <div
        style={{
          width: 240,
          flexShrink: 0,
          height: "100%",
          display: "flex",
          flexDirection: "column",
          borderRight: "1px solid var(--borderFaintColor)",
        }}
      >
        <VmSearch store={store} />
        <div style={{ flex: 1, minHeight: 0 }}>
          <HostList store={store} onAdd={() => openHostForm()} onEdit={(h) => openHostForm(h)} />
        </div>
      </div>
      <div style={{ flex: 1, minWidth: 0, height: "100%", display: "flex", flexDirection: "column" }}>
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowX: "hidden",
            overflowY: "auto",
            padding: "var(--padding) calc(var(--padding) * 2)",
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, marginBottom: 16 }}>
            <h2
              style={{
                margin: 0,
                flex: "1 1 160px",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {host?.name ?? ""}
              {state?.via && (
                <>
                  {" "}
                  <ViaNode via={state.via} />
                </>
              )}
            </h2>
            {TYPE_FILTERS.map(([t, label]) => (
              <Button key={t} primary={store.typeFilter === t} label={label} onClick={() => store.setTypeFilter(t)} />
            ))}
            <Button label="Créer une VM" disabled={!host || nodes.length === 0} onClick={() => setCreating("vm")} />
            <Button label="Créer un CT" disabled={!host || nodes.length === 0} onClick={() => setCreating("ct")} />
            <Button label="Sauvegardes planifiées" disabled={!host} onClick={openWith(setJobsOpen)} />
            <Button label="Administration" disabled={!host} onClick={openWith(setAdminOpen)} />
            <div style={{ flex: "0 1 220px", minWidth: 120 }}>
              <SearchInput value={store.filter} onChange={(v) => store.setFilter(v)} placeholder="Filtrer" />
            </div>
            <Icon
              material="refresh"
              style={{ flexShrink: 0 }}
              interactive
              tooltip="Rafraîchir"
              onClick={() => store.refresh().catch((e: unknown) => Notifications.error(errorMessage(e)))}
            />
          </div>
          {store.watchError !== null && (
            <div style={{ color: "var(--colorError)", marginBottom: 12 }}>{store.watchError}</div>
          )}
          {state?.status === "down" && (
            <div style={{ color: "var(--colorError)", marginBottom: 12 }}>{state.error ?? "injoignable"}</div>
          )}
          {host && store.resources.length === 0 && state?.status !== "down" && <Spinner center />}
          {host && store.resources.length > 0 && (
            <div style={{ minWidth: 0, overflowX: "auto" }}>
              <div style={{ minWidth: TABLE_MIN_WIDTH }}>
                <ResourceTable
                  resources={store.visibleResources}
                  selectedId={store.selectedResourceId}
                  onOpen={(r) => store.selectResource(r.id)}
                />
              </div>
            </div>
          )}
        </div>
        {host && <TasksPanel ipc={ipc} hostId={host.id} tasks={store.tasks} active={task} onOpen={setTask} />}
        <ConsolePanel
          ipc={ipc}
          tabs={tabs}
          activeKey={current}
          onSelect={setActiveTab}
          onClose={closeTab}
          onEnd={onTabEnd}
          renderVnc={(t, active) => (
            <VncView ipc={ipc} tab={t} active={active} onEnd={onTabEnd} onDetached={closeTab} />
          )}
        />
      </div>
      <ResourceDetails
        resource={store.selectedResource}
        ipc={ipc}
        hostId={host?.id}
        resources={store.resources}
        tasks={store.tasks}
        onAction={(r, act) => store.guestAction(r, act)}
        onTask={(upid, node) => host && setTask({ hostId: host.id, node, upid })}
        onShell={openShell}
        onConsole={openConsole}
        onClose={() => store.selectResource(null)}
      />
      <JobsPanel
        ipc={ipc}
        hostId={host?.id}
        open={jobsOpen}
        resources={store.resources}
        onClose={() => setJobsOpen(false)}
      />
      <AdminPage
        ipc={ipc}
        hostId={host?.id}
        hostTokenId={host?.tokenId}
        nodes={nodes}
        onTask={(upid, node) => host && setTask({ hostId: host.id, node, upid })}
        open={adminOpen}
        onClose={() => setAdminOpen(false)}
      />
      {createProps && creating === "vm" && <CreateVmWizard key={`create-vm:${host.id}`} {...createProps} />}
      {createProps && creating === "ct" && <CreateCtWizard key={`create-ct:${host.id}`} {...createProps} />}
      {hostFormDialog}
    </div>
  );
});
