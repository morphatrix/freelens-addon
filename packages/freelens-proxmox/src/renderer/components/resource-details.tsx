import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { DESTRUCTIVE_ACTIONS } from "../../common/types";
import { availableActions } from "../../common/validate";
import { actionLabel, errorMessage, formatBytes, formatPercent, formatUptime, stateColor, stateLabel } from "../format";
import { BackupNowButton } from "./backup-now-dialog";
import { BackupsSection } from "./backups-section";
import { confirmAction } from "./confirm";
import { SnapshotsSection } from "./snapshots-section";

import type { GuestAction, PveResource, PveTask } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Drawer, DrawerItem, Notifications } = Renderer.Component;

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
      Notifications.error(`${r.name} : ${errorMessage(e)}`);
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
  const guest = r !== undefined && (r.type === "qemu" || r.type === "lxc") && !r.template && r.vmid !== undefined;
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
                label={actionLabel(a)}
                disabled={busy}
                onClick={() => trigger(r, a)}
              />
            ))}
            {r.type === "node" && r.status === "online" && (
              <Button label="Shell" disabled={busy} onClick={() => onShell(r)} />
            )}
            {(r.type === "qemu" || r.type === "lxc") && r.status === "running" && (
              <Button label="Console" disabled={busy} onClick={() => onConsole(r)} />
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
            <SnapshotsSection
              key={`snapshots:${hostId}/${r.id}`}
              ipc={ipc}
              hostId={hostId}
              resource={r}
              tasks={tasks}
              onTask={onTask}
            />
          )}
          {hostId !== undefined && (guest || (r.type === "storage" && r.content?.split(",").includes("backup"))) && (
            <BackupsSection
              key={`backups:${hostId}/${r.id}`}
              ipc={ipc}
              hostId={hostId}
              resource={r}
              resources={resources}
              tasks={tasks}
              onTask={onTask}
            />
          )}
        </div>
      )}
    </Drawer>
  );
}
