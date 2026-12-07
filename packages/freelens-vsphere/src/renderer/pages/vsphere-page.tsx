import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { svgDataUri, VSPHERE_MARK_SVG } from "../../common/logo";
import { VM_PRIVILEGE } from "../../common/types";
import { AdminPage } from "../components/admin/admin-page";
import { AuthBanner } from "../components/auth-banner";
import { CONSOLE_ZONE_ATTR } from "../components/console-panel";
import { CreateVmWizard } from "../components/create-vm-wizard";
import { HostForm } from "../components/host-form";
import { HostList } from "../components/host-list";
import { InventoryTree } from "../components/inventory-tree";
import { ResourceDetails } from "../components/resource-details";
import { ResourceTable } from "../components/resource-table";
import { TasksPanel } from "../components/tasks-panel";
import { VmSearch } from "../components/vm-search";
import { errorMessage, uiError } from "../format";
import { VsphereStore } from "../store";

import type { HostConfig } from "../../common/types";
import type { IpcLike, TypeFilter } from "../store";

const { Button, Icon, Notifications, SearchInput, Spinner } = Renderer.Component;

/** Below this width the table scrolls sideways instead of squeezing its columns. */
const TABLE_MIN_WIDTH = 820;

export interface VspherePageProps {
  ipc: IpcLike;
}

interface HostFormTarget {
  key: number;
  host?: HostConfig;
}

const TYPE_FILTERS: [TypeFilter, string][] = [
  ["all", "Tout"],
  ["vm", "VM"],
  ["host", "Hôtes"],
  ["datastore", "Stockages"],
  ["network", "Réseaux"],
];

export const VspherePage = observer(({ ipc }: VspherePageProps) => {
  const [store] = useState(() => new VsphereStore());
  const [hostForm, setHostForm] = useState<HostFormTarget | null>(null);
  const [task, setTask] = useState<string | null>(null);
  const [unblocking, setUnblocking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [admin, setAdmin] = useState(false);

  useEffect(() => {
    const dispose = store.attach(ipc);
    return () => {
      store.select(null);
      dispose();
    };
  }, [store, ipc]);

  // A task detail opened on a vCenter does not follow the selection to another one.
  useEffect(() => {
    setTask(null);
    setCreating(false);
    setAdmin(false);
  }, [store.selectedHostId]);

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
            <p style={{ color: "var(--colorError)" }}>Impossible de lire les vCenter : {error}</p>
            <Button primary label="Réessayer" onClick={() => store.reloadHosts().catch(() => undefined)} />
          </>
        )}
      </div>
    );
  }

  if (store.hosts.length === 0) {
    return (
      <div style={centered}>
        <img src={svgDataUri(VSPHERE_MARK_SVG)} width={120} height={20} alt="" />
        <p>Aucun vCenter</p>
        <Button primary label="Ajouter" onClick={() => openHostForm()} />
        {hostFormDialog}
      </div>
    );
  }

  const host = store.selectedHost;
  const state = host ? store.states.get(host.id) : undefined;
  // Re-entering the same password does not unblock: main needs an explicit request.
  const unblock = async (id: string) => {
    setUnblocking(true);
    try {
      await store.unblock(id);
    } catch (e) {
      Notifications.error(uiError(e));
    } finally {
      setUnblocking(false);
    }
  };

  // The creation needs a datacenter in the selection, and the privilege on its VM folder.
  const target = store.createTarget;
  const missingCreate =
    target?.vmFolder === undefined ? undefined : store.missingPrivilegeId(target.vmFolder, VM_PRIVILEGE.create);
  const newVmOff =
    target === undefined
      ? "sélectionner un datacenter ou un objet qu’il contient"
      : missingCreate !== undefined
        ? `droit manquant : ${missingCreate}`
        : undefined;

  return (
    <div style={root}>
      <div
        style={{
          width: 260,
          flexShrink: 0,
          height: "100%",
          display: "flex",
          flexDirection: "column",
          borderRight: "1px solid var(--borderFaintColor)",
        }}
      >
        <VmSearch store={store} />
        <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          <HostList store={store} onAdd={() => openHostForm()} onEdit={(h) => openHostForm(h)} />
          {host && store.tree.length > 0 && (
            <InventoryTree
              tree={store.tree}
              selectedId={store.selectedTreeId}
              onSelect={(id) => store.selectTreeNode(id)}
            />
          )}
        </div>
      </div>
      <div
        {...{ [CONSOLE_ZONE_ATTR]: "" }}
        style={{ flex: 1, minWidth: 0, height: "100%", display: "flex", flexDirection: "column" }}
      >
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
              {state?.version && (
                <span style={{ fontSize: "small", color: "var(--textColorSecondary)", marginLeft: 8 }}>
                  vCenter {state.version}
                </span>
              )}
            </h2>
            {host && (
              <Button
                primary={admin}
                label="Administration"
                onClick={() => setAdmin((a) => !a)}
                tooltip="Rôles, permissions, alarmes, licences, santé"
              />
            )}
            {!admin &&
              TYPE_FILTERS.map(([t, label]) => (
                <Button key={t} primary={store.typeFilter === t} label={label} onClick={() => store.setTypeFilter(t)} />
              ))}
            {!admin && (
              <div style={{ flex: "0 1 220px", minWidth: 120 }}>
                <SearchInput value={store.filter} onChange={(v) => store.setFilter(v)} placeholder="Filtrer" />
              </div>
            )}
            <Button
              label="Nouvelle VM"
              disabled={newVmOff !== undefined}
              tooltip={newVmOff}
              onClick={() => setCreating(true)}
            />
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
          {host && state?.status === "auth" && (
            <AuthBanner
              state={state}
              waiting={unblocking}
              onEdit={() => openHostForm(host)}
              onReconnect={() => void unblock(host.id)}
            />
          )}
          {state?.status === "down" && (
            <div style={{ color: "var(--colorError)", marginBottom: 12 }}>{uiError(state.error ?? "injoignable")}</div>
          )}
          {host && admin && <AdminPage key={host.id} store={store} ipc={ipc} hostId={host.id} />}
          {host && !admin && store.objects.length === 0 && state?.status !== "down" && state?.status !== "auth" && (
            <Spinner center />
          )}
          {host && !admin && store.objects.length > 0 && (
            <div style={{ minWidth: 0, overflowX: "auto" }}>
              <div style={{ minWidth: TABLE_MIN_WIDTH }}>
                <ResourceTable
                  objects={store.visibleObjects}
                  selectedId={store.selectedId}
                  locationOf={(id) => store.locationOf(id)}
                  onOpen={(o) => store.selectObject(o.id)}
                />
              </div>
            </div>
          )}
        </div>
        {host && (
          <TasksPanel
            ipc={ipc}
            store={store}
            hostId={host.id}
            tasks={store.tasks}
            active={task}
            onOpen={setTask}
            onUpdate={(t) => store.mergeTask(t)}
          />
        )}
      </div>
      <ResourceDetails store={store} ipc={ipc} onTask={setTask} onClose={() => store.selectObject(null)} />
      {hostFormDialog}
      {creating && host && target && (
        <CreateVmWizard
          store={store}
          ipc={ipc}
          hostId={host.id}
          dcId={target.id}
          dcName={target.name}
          onClose={() => setCreating(false)}
          onTask={setTask}
        />
      )}
    </div>
  );
});
