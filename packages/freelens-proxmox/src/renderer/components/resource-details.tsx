import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { effective } from "../../common/config";
import { DESTRUCTIVE_ACTIONS, IPC } from "../../common/types";
import { availableActions } from "../../common/validate";
import { actionLabel, formatBytes, formatPercent, formatUptime, stateColor, stateLabel, uiError } from "../format";
import { destroyBlocker } from "../guest-forms";
import { FirewallSection } from "./admin/firewall-section";
import { BackupNowButton } from "./backup-now-dialog";
import { BackupsSection } from "./backups-section";
import { CloneDialog, DestroyDialog, MigrateDialog } from "./clone-dialog";
import { CollapsibleSection } from "./collapsible-section";
import { type EditCtx, useGuestConfig } from "./config-dialogs";
import { confirmAction, confirmTemplate } from "./confirm";
import { HardwareSection } from "./hardware-section";
import { NetworkPanel } from "./network-panel";
import { OptionsSection } from "./options-section";
import { SnapshotsSection } from "./snapshots-section";
import { StorageContentPanel } from "./storage-content-panel";

import type { GuestAction, NodeCaps, PveResource, PveTask } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Drawer, DrawerItem, Notifications, Spinner } = Renderer.Component;

export interface ResourceDetailsProps {
  resource: PveResource | undefined;
  ipc: IpcLike;
  /** Selected host, for the snapshot and backup calls. */
  hostId: string | undefined;
  /** Resources of the host, for the restore dialog. */
  resources: PveResource[];
  /** Tasks of the host: finished ones refresh the snapshot and backup lists. */
  tasks: PveTask[];
  /** Runs the action and resolves to the UPID of the task it started. */
  onAction: (r: PveResource, act: GuestAction) => Promise<string>;
  onTask: (upid: string, node: string) => void;
  onShell: (r: PveResource) => void;
  onConsole: (r: PveResource) => void;
  onClose: () => void;
}

interface GuestConfigSectionsProps {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  tasks: PveTask[];
  onTask: (upid: string, node: string) => void;
}

interface LifecycleProps {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  caps: NodeCaps | null;
  /** Null while the configuration is unavailable: deletion stays disabled then. */
  protection: boolean | null;
  onTask: (upid: string, node: string) => void;
}

type LifecycleDialog = "clone" | "migrate" | "destroy";

/** Clone, template conversion, migration and deletion of a guest. */
function GuestLifecycle({ ipc, hostId, resource: r, caps, protection, onTask }: LifecycleProps) {
  const [dialog, setDialog] = useState<LifecycleDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => setDialog(null);
  const blocker = protection === null ? "Configuration indisponible." : destroyBlocker(r, protection);
  const others = (caps?.clusterNodes ?? []).filter((n) => n !== r.node);
  const canMigrate = (caps?.clusterNodes.length ?? 0) > 1 && others.length > 0;

  const toTemplate = () => {
    if (r.vmid === undefined) return;
    const vmid = r.vmid;
    setBusy(true);
    confirmTemplate(
      r,
      async () => {
        try {
          const upid: string | null = await ipc.invoke(IPC.guestTemplate, hostId, r.node, r.type, vmid);
          if (upid !== null) onTask(upid, r.node);
        } catch (e) {
          Notifications.error(`${r.name} : ${uiError(e)}`);
        } finally {
          setBusy(false);
        }
      },
      () => setBusy(false),
    );
  };

  return (
    <div style={{ marginTop: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <Button outlined label="Cloner" disabled={busy} onClick={() => setDialog("clone")} />
        {r.status === "stopped" && r.template !== true && (
          <Button outlined label="Convertir en modèle" disabled={busy} onClick={toTemplate} />
        )}
        {canMigrate && <Button outlined label="Migrer" disabled={busy} onClick={() => setDialog("migrate")} />}
        <Button accent label="Supprimer" disabled={busy || blocker !== null} onClick={() => setDialog("destroy")} />
      </div>
      {blocker !== null && (
        <div style={{ color: "var(--textColorSecondary)", marginTop: 4 }}>Suppression : {blocker}</div>
      )}
      {dialog === "clone" && (
        <CloneDialog
          key={`clone-dialog:${hostId}/${r.id}`}
          ipc={ipc}
          hostId={hostId}
          resource={r}
          caps={caps}
          onClose={close}
          onTask={onTask}
        />
      )}
      {dialog === "migrate" && (
        <MigrateDialog
          key={`migrate-dialog:${hostId}/${r.id}`}
          ipc={ipc}
          hostId={hostId}
          resource={r}
          nodes={others}
          onClose={close}
          onTask={onTask}
        />
      )}
      {dialog === "destroy" && (
        <DestroyDialog
          key={`destroy-dialog:${hostId}/${r.id}`}
          ipc={ipc}
          hostId={hostId}
          resource={r}
          onClose={close}
          onTask={onTask}
        />
      )}
    </div>
  );
}

/** Hardware and options share one configuration load; a template is read-only. */
function GuestConfigSections({ ipc, hostId, resource: r, tasks, onTask }: GuestConfigSectionsProps) {
  const { load, caps, reload } = useGuestConfig(ipc, hostId, r, tasks);
  const protection = load.status === "ok" ? effective(load.config, "protection") === "1" : null;
  const lifecycle = (
    <CollapsibleSection id="lifecycle" title="Cycle de vie" defaultOpen>
      <GuestLifecycle
        key={`lifecycle:${hostId}/${r.id}`}
        ipc={ipc}
        hostId={hostId}
        resource={r}
        caps={caps}
        protection={protection}
        onTask={onTask}
      />
    </CollapsibleSection>
  );
  if (load.status === "loading")
    return (
      <>
        {lifecycle}
        <div style={{ marginTop: 16 }}>
          <Spinner /> Chargement de la configuration...
        </div>
      </>
    );
  if (load.status === "error")
    return (
      <>
        {lifecycle}
        <div style={{ marginTop: 16, color: "var(--colorError)" }}>Configuration indisponible : {load.message}</div>
      </>
    );
  const ctx: EditCtx = { ipc, hostId, resource: r, config: load.config, caps, onTask, reload };
  const readOnly = r.template === true;
  return (
    <>
      {lifecycle}
      <CollapsibleSection id="hardware" title="Matériel">
        <HardwareSection key={`hardware:${hostId}/${r.id}`} ctx={ctx} readOnly={readOnly} />
      </CollapsibleSection>
      <CollapsibleSection id="options" title="Options">
        <OptionsSection key={`options:${hostId}/${r.id}`} ctx={ctx} readOnly={readOnly} />
      </CollapsibleSection>
    </>
  );
}

export function ResourceDetails({
  resource,
  ipc,
  hostId,
  resources,
  tasks,
  onAction,
  onTask,
  onShell,
  onConsole,
  onClose,
}: ResourceDetailsProps) {
  const [busy, setBusy] = useState(false);

  const run = async (r: PveResource, act: GuestAction) => {
    setBusy(true);
    try {
      onTask(await onAction(r, act), r.node);
    } catch (e) {
      Notifications.error(`${r.name} : ${uiError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const trigger = (r: PveResource, act: GuestAction) => {
    if (DESTRUCTIVE_ACTIONS.has(act)) {
      // Disabled while the dialog is open, so that it cannot be opened twice.
      setBusy(true);
      confirmAction(
        r,
        act,
        () => run(r, act),
        () => setBusy(false),
      );
    } else void run(r, act);
  };

  const r = resource;
  // Templates get neither snapshots nor backup.
  const anyGuest = r !== undefined && (r.type === "qemu" || r.type === "lxc") && r.vmid !== undefined;
  const guest = anyGuest && !r.template;
  return (
    <Drawer open={r !== undefined} title={r?.name ?? ""} onClose={onClose} size="520px">
      {r && (
        <div style={{ padding: "var(--padding)" }}>
          <DrawerItem name="État">
            <span style={{ color: stateColor(r.status) }}>{stateLabel(r.status)}</span>
          </DrawerItem>
          {r.vmid !== undefined && <DrawerItem name="ID">{r.vmid}</DrawerItem>}
          <DrawerItem name="Nœud">{r.node}</DrawerItem>
          <DrawerItem name="CPU">
            {formatPercent(r.cpu)}
            {r.maxcpu !== undefined ? ` (${r.maxcpu} vCPU)` : ""}
          </DrawerItem>
          <DrawerItem name="Mémoire">
            {formatBytes(r.mem)} / {formatBytes(r.maxmem)}
          </DrawerItem>
          <DrawerItem name="Disque">
            {formatBytes(r.disk)} / {formatBytes(r.maxdisk)}
          </DrawerItem>
          <DrawerItem name="Uptime">{formatUptime(r.uptime)}</DrawerItem>
          {r.netin !== undefined && <DrawerItem name="Réseau entrant">{formatBytes(r.netin)}</DrawerItem>}
          {r.netout !== undefined && <DrawerItem name="Réseau sortant">{formatBytes(r.netout)}</DrawerItem>}
          {r.tags && r.tags.length > 0 && <DrawerItem name="Tags">{r.tags.join(", ")}</DrawerItem>}
          {r.storage && <DrawerItem name="Stockage">{r.storage}</DrawerItem>}
          {r.content && <DrawerItem name="Contenu">{r.content}</DrawerItem>}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 16 }}>
            {availableActions(r).map((a) => (
              <Button
                key={a}
                primary={a === "start" || a === "resume"}
                outlined={!(a === "start" || a === "resume")}
                label={actionLabel(a)}
                disabled={busy}
                onClick={() => trigger(r, a)}
              />
            ))}
            {r.type === "node" && r.status === "online" && (
              <Button outlined label="Shell" disabled={busy} onClick={() => onShell(r)} />
            )}
            {(r.type === "qemu" || r.type === "lxc") && r.status === "running" && (
              <Button outlined label="Console" disabled={busy} onClick={() => onConsole(r)} />
            )}
            {guest && hostId !== undefined && (
              <BackupNowButton
                key={`backup-now:${hostId}/${r.id}`}
                ipc={ipc}
                hostId={hostId}
                resource={r}
                onTask={onTask}
              />
            )}
          </div>
          {guest && hostId !== undefined && (
            <CollapsibleSection id="snapshots" title="Snapshots">
              <SnapshotsSection
                key={`snapshots:${hostId}/${r.id}`}
                ipc={ipc}
                hostId={hostId}
                resource={r}
                tasks={tasks}
                onTask={onTask}
              />
            </CollapsibleSection>
          )}
          {anyGuest && hostId !== undefined && (
            <GuestConfigSections
              key={`config:${hostId}/${r.id}`}
              ipc={ipc}
              hostId={hostId}
              resource={r}
              tasks={tasks}
              onTask={onTask}
            />
          )}
          {guest && hostId !== undefined && r.vmid !== undefined && (
            <CollapsibleSection id="firewall" title="Pare-feu">
              <FirewallSection
                key={`firewall:${hostId}/${r.id}`}
                ipc={ipc}
                hostId={hostId}
                node={r.node}
                type={r.type === "lxc" ? "lxc" : "qemu"}
                vmid={r.vmid}
              />
            </CollapsibleSection>
          )}
          {hostId !== undefined && r.type === "storage" && (
            <CollapsibleSection id="content" title="Contenu">
              <StorageContentPanel
                key={`content:${hostId}/${r.id}`}
                ipc={ipc}
                hostId={hostId}
                resource={r}
                resources={resources}
                tasks={tasks}
                onTask={onTask}
              />
            </CollapsibleSection>
          )}
          {hostId !== undefined && r.type === "node" && (
            <CollapsibleSection id="network" title="Réseau">
              <NetworkPanel
                key={`network:${hostId}/${r.id}`}
                ipc={ipc}
                hostId={hostId}
                resource={r}
                tasks={tasks}
                onTask={onTask}
              />
            </CollapsibleSection>
          )}
          {hostId !== undefined && (guest || (r.type === "storage" && r.content?.split(",").includes("backup"))) && (
            <CollapsibleSection id="backups" title="Sauvegardes">
              <BackupsSection
                key={`backups:${hostId}/${r.id}`}
                ipc={ipc}
                hostId={hostId}
                resource={r}
                resources={resources}
                tasks={tasks}
                onTask={onTask}
              />
            </CollapsibleSection>
          )}
        </div>
      )}
    </Drawer>
  );
}
