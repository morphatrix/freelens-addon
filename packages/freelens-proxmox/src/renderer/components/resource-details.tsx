import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { DESTRUCTIVE_ACTIONS } from "../../common/types";
import { actionsFor } from "../../common/validate";
import { actionLabel, errorMessage, formatBytes, formatPercent, formatUptime, stateColor, stateLabel } from "../format";
import { confirmAction } from "./confirm";

import type { GuestAction, PveResource } from "../../common/types";

const { Button, Drawer, DrawerItem, Notifications } = Renderer.Component;

export interface ResourceDetailsProps {
  resource: PveResource | undefined;
  /** Runs the action and resolves to the UPID of the task it started. */
  onAction: (r: PveResource, act: GuestAction) => Promise<string>;
  onTask: (upid: string, node: string) => void;
  onClose: () => void;
}

/** Actions offered for a guest in the given state; none for nodes, storages and templates. */
export function availableActions(r: PveResource): GuestAction[] {
  if ((r.type !== "qemu" && r.type !== "lxc") || r.template || r.vmid === undefined) return [];
  const allowed = actionsFor(r.type);
  const wanted: GuestAction[] =
    r.status === "stopped"
      ? ["start"]
      : r.status === "paused" || r.status === "suspended"
        ? ["resume"]
        : r.status === "running"
          ? ["shutdown", "reboot", "suspend", "stop"]
          : [];
  return wanted.filter((a) => allowed.includes(a));
}

export function ResourceDetails({ resource, onAction, onTask, onClose }: ResourceDetailsProps) {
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
          </div>
        </div>
      )}
    </Drawer>
  );
}
