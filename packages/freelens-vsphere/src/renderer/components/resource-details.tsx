import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import { CONFIRM_ACTIONS, IPC } from "../../common/types";
import { hostActionsFor, vmActionsFor } from "../../common/validate";
import { actionLabel, formatMhz, KIND_LABEL, objectState, uiError } from "../format";
import { PermissionsSection } from "./admin/permissions";
import { CollapsibleSection } from "./collapsible-section";
import { confirmAction, maintenanceWarning } from "./confirm";
import { DatastoreBrowser } from "./datastore-browser";
import { HostNetworkSection, NetworkInfoSection } from "./host-network";
import { memText, storageText } from "./resource-table";
import { SnapshotsSection } from "./snapshots-section";
import { EventList } from "./tasks-panel";
import { VmHardwareSection } from "./vm-hardware";
import { VmLifecycleSection } from "./vm-lifecycle-section";

import type { HostAction, VmAction, VsObject } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, Drawer, DrawerItem, Notifications } = Renderer.Component;

type Act = VmAction | HostAction;

export interface ResourceDetailsProps {
  store: VsphereStore;
  ipc: IpcLike;
  /** Opens the detail of the task an action started. */
  onTask: (key: string) => void;
  onClose: () => void;
}

const TOOLS: Record<string, string> = {
  guestToolsRunning: "En marche",
  guestToolsNotRunning: "Arrêtés",
  guestToolsExecutingScripts: "Exécution de scripts",
};

const isPrimary = (a: string): boolean => a === "powerOn" || a === "exitMaintenance";

function cpuDetail(o: VsObject): string {
  if (o.kind === "host") {
    const cores = o.cpuCount === undefined ? "" : ` (${o.cpuCount} cœurs)`;
    const total = o.cpuMhzTotal === undefined ? "" : ` / ${formatMhz(o.cpuMhzTotal)}`;
    return `${formatMhz(o.cpuUsageMhz)}${total}${cores}`;
  }
  const count = o.cpuCount === undefined ? "" : ` (${o.cpuCount} vCPU)`;
  return `${formatMhz(o.cpuUsageMhz)}${count}`;
}

export const ResourceDetails = observer(({ store, ipc, onTask, onClose }: ResourceDetailsProps) => {
  // Key (host and object) of the action in flight: the buttons of another object are never disabled by it.
  const [running, setRunning] = useState<string | null>(null);
  const o = store.selectedObject;
  const hostId = store.selectedHostId;
  const [browsing, setBrowsing] = useState<string | null>(null);
  const busy = o !== undefined && running === `${hostId}/${o.id}`;

  /** Runs on the host captured with the object; the result is dropped once another host is selected. */
  const run = async (host: string, target: VsObject, act: Act) => {
    const key = `${host}/${target.id}`;
    setRunning(key);
    try {
      const task =
        target.kind === "vm"
          ? await store.vmAction(host, target.id, act as VmAction)
          : await store.hostAction(host, target.id, act as HostAction);
      if (store.selectedHostId !== host) return;
      if (task !== null) onTask(task);
      else Notifications.ok(`${actionLabel(act)} : demande envoyée à ${target.name}`);
    } catch (e) {
      Notifications.error(`${target.name} : ${uiError(e)}`);
    } finally {
      setRunning((cur) => (cur === key ? null : cur));
    }
  };

  const trigger = (target: VsObject, act: Act) => {
    if (hostId === null) return;
    const host = hostId;
    if (!CONFIRM_ACTIONS.has(act)) {
      void run(host, target, act);
      return;
    }
    const warning =
      act === "enterMaintenance"
        ? maintenanceWarning(store.poweredOnVmsOf(target.id), store.inCluster(target.id))
        : undefined;
    // Nothing is disabled while the dialog is open: it is modal, and whether it calls cancel on Escape or on a
    // click outside is not documented, so no state may wait for that call.
    confirmAction(target, act, warning, () => run(host, target, act));
  };

  /** The vCenter's own console, in a window of main; the fallback when the ESXi cannot be reached from here. */
  const openVcenterConsole = (host: string, vm: VsObject) => {
    ipc
      .invoke(IPC.consoleWindow, host, vm.id, vm.name)
      .catch((e: unknown) => Notifications.error(`${vm.name} : ${uiError(e)}`));
  };

  const consoleOff = o?.kind === "vm" ? store.consoleUnavailable(o) : undefined;

  const actions: Act[] = o ? (o.kind === "vm" ? vmActionsFor(o) : hostActionsFor(o)) : [];
  const state = o ? objectState(o) : undefined;
  const hostOf = o?.kind === "vm" && o.host !== undefined ? store.byId.get(o.host) : undefined;

  return (
    <Drawer open={o !== undefined} title={o?.name ?? ""} onClose={onClose} size="520px">
      {o && (
        <div style={{ padding: "var(--padding)" }}>
          {actions.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
              {actions.map((a) => {
                const missing = store.missingPrivilege(o.id, a);
                return (
                  <Button
                    key={a}
                    primary={isPrimary(a)}
                    outlined={!isPrimary(a)}
                    label={actionLabel(a)}
                    disabled={busy || missing !== undefined}
                    // Native title: a disabled button gets no mouse events, so the host tooltip would not show.
                    title={missing !== undefined ? `droit manquant : ${missing}` : undefined}
                    onClick={() => trigger(o, a)}
                  />
                );
              })}
            </div>
          )}
          {o.kind === "vm" && hostId !== null && !o.template && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
              <Button
                outlined
                label="Console"
                disabled={consoleOff !== undefined}
                title={consoleOff}
                onClick={() => store.openConsole(hostId, o)}
              />
              <Button
                outlined
                label="Console vCenter"
                disabled={consoleOff !== undefined}
                title={consoleOff}
                onClick={() => openVcenterConsole(hostId, o)}
              />
            </div>
          )}
          <DrawerItem name="Type">{KIND_LABEL[o.kind]}</DrawerItem>
          <DrawerItem name="État">
            <span style={{ color: state?.color }}>{state?.label}</span>
            {o.template ? " (modèle)" : ""}
          </DrawerItem>
          <DrawerItem name="Identifiant">{o.id}</DrawerItem>
          {o.kind === "vm" && <DrawerItem name="Hôte">{hostOf?.name ?? o.host ?? "-"}</DrawerItem>}
          {o.kind === "vm" && <DrawerItem name="Système invité">{o.guestOs ?? "-"}</DrawerItem>}
          {o.kind === "vm" && (
            <DrawerItem name="VMware Tools">
              {o.toolsStatus === undefined ? "-" : (TOOLS[o.toolsStatus] ?? o.toolsStatus)}
            </DrawerItem>
          )}
          {o.kind === "vm" && <DrawerItem name="Adresse IP">{o.ip ?? "-"}</DrawerItem>}
          {(o.kind === "vm" || o.kind === "host") && <DrawerItem name="CPU">{cpuDetail(o)}</DrawerItem>}
          {(o.kind === "vm" || o.kind === "host") && <DrawerItem name="Mémoire">{memText(o)}</DrawerItem>}
          {(o.kind === "vm" || o.kind === "datastore") && (
            <DrawerItem name="Stockage">
              {storageText(o)}
              {o.dsType ? ` (${o.dsType})` : ""}
            </DrawerItem>
          )}
          {o.kind === "network" && (
            <DrawerItem name="Réseau">
              {o.netKind === "distributed" ? "Groupe de ports distribué" : "Standard"}
            </DrawerItem>
          )}
          {o.kind === "host" && hostId !== null && (
            <>
              <CollapsibleSection id="network" title="Réseau">
                <HostNetworkSection key={`${hostId}/${o.id}`} store={store} ipc={ipc} hostId={hostId} host={o} />
              </CollapsibleSection>
            </>
          )}
          {o.kind === "network" && hostId !== null && (
            <NetworkInfoSection key={`${hostId}/${o.id}`} ipc={ipc} hostId={hostId} net={o} />
          )}
          {o.kind === "datastore" && hostId !== null && (
            <>
              <CollapsibleSection id="files" title="Fichiers">
                <div style={{ marginBottom: 8 }}>
                  <Button
                    outlined
                    label={browsing === `${hostId}/${o.id}` ? "Fermer" : "Parcourir"}
                    onClick={() => setBrowsing(browsing === `${hostId}/${o.id}` ? null : `${hostId}/${o.id}`)}
                  />
                </div>
                {browsing === `${hostId}/${o.id}` && (
                  <DatastoreBrowser key={`${hostId}/${o.id}`} ipc={ipc} hostId={hostId} ds={o} onTask={onTask} />
                )}
              </CollapsibleSection>
            </>
          )}
          {o.kind === "vm" && hostId !== null && (
            <>
              <CollapsibleSection id="lifecycle" title="Cycle de vie" defaultOpen>
                <VmLifecycleSection
                  key={`${hostId}/${o.id}`}
                  store={store}
                  ipc={ipc}
                  hostId={hostId}
                  vm={o}
                  onTask={onTask}
                />
              </CollapsibleSection>
            </>
          )}
          {o.kind === "vm" && hostId !== null && (
            <>
              <CollapsibleSection id="hardware" title="Matériel">
                <VmHardwareSection
                  key={`${hostId}/${o.id}`}
                  store={store}
                  ipc={ipc}
                  hostId={hostId}
                  vm={o}
                  onTask={onTask}
                />
              </CollapsibleSection>
            </>
          )}
          {o.kind === "vm" && hostId !== null && !o.template && (
            <>
              <CollapsibleSection id="snapshots" title="Snapshots">
                <SnapshotsSection
                  key={`${hostId}/${o.id}`}
                  store={store}
                  ipc={ipc}
                  hostId={hostId}
                  vm={o}
                  onTask={onTask}
                />
              </CollapsibleSection>
            </>
          )}
          {hostId !== null && (
            <>
              <CollapsibleSection id="permissions" title="Permissions">
                <PermissionsSection
                  key={`${hostId}/${o.id}`}
                  store={store}
                  ipc={ipc}
                  hostId={hostId}
                  entity={{ id: o.id, name: o.name }}
                />
              </CollapsibleSection>
            </>
          )}
          {hostId !== null && (
            <>
              <CollapsibleSection id="events" title="Événements">
                <EventList key={`${hostId}/${o.id}`} ipc={ipc} hostId={hostId} entityId={o.id} />
              </CollapsibleSection>
            </>
          )}
        </div>
      )}
    </Drawer>
  );
});
