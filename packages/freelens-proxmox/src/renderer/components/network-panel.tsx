import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC_STORAGE } from "../../common/ipc-storage";
import { uiError } from "../format";
import { relatedTaskKey } from "../related-tasks";
import { applyRisk, ifaceRisk } from "../storage-view";
import { confirmNetApply, confirmNetDelete, confirmNetRevert } from "./confirm";
import { NetIfaceDialog } from "./net-iface-dialog";

import type { NetListResult } from "../../common/ipc-storage";
import type { NetIface } from "../../common/network";
import type { PveResource, PveTask } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Spinner } = Renderer.Component;

export interface NetworkPanelProps {
  ipc: IpcLike;
  hostId: string;
  /** A node resource. */
  resource: PveResource;
  tasks: PveTask[];
  onTask: (upid: string, node: string) => void;
}

type Load = { status: "loading" } | { status: "error"; message: string } | ({ status: "ok" } & NetListResult);

const NET_TASK_TYPES = ["srvreload"] as const;
const EDITABLE = ["bridge", "vlan", "bond", "eth"];
const REMOVABLE = ["bridge", "vlan", "bond"];
const cell = { padding: "4px 8px", textAlign: "left", verticalAlign: "top" } as const;
const errorStyle = { color: "var(--colorError)" } as const;

function detail(i: NetIface): string {
  const parts: string[] = [];
  if (i.bridgePorts !== undefined) parts.push(`ports ${i.bridgePorts}`);
  if (i.slaves !== undefined) parts.push(`esclaves ${i.slaves}`);
  if (i.bondMode !== undefined) parts.push(i.bondMode);
  if (i.vlanId !== undefined) parts.push(`vlan ${i.vlanId} sur ${i.vlanRawDevice ?? "?"}`);
  if (i.bridgeVlanAware) parts.push("VLAN aware");
  if (i.mtu !== undefined) parts.push(`mtu ${i.mtu}`);
  return parts.join(", ");
}

export function NetworkPanel({ ipc, hostId, resource: r, tasks, onTask }: NetworkPanelProps) {
  const node = r.node;
  const key = relatedTaskKey(tasks, undefined, NET_TASK_TYPES);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<{ existing?: NetIface } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [opError, setOpError] = useState<string | null>(null);

  // The key and the counter are triggers only.
  useEffect(() => {
    let current = true;
    setLoad((cur) => (cur.status === "ok" ? cur : { status: "loading" }));
    setLoading(true);
    ipc
      .invoke(IPC_STORAGE.netList, hostId, node)
      .then((res: NetListResult) => current && setLoad({ status: "ok", ...res }))
      .catch((e: unknown) => current && setLoad({ status: "error", message: uiError(e) }))
      .finally(() => current && setLoading(false));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node, key, reload]);

  const refresh = () => setReload((c) => c + 1);
  const ifaces = load.status === "ok" ? load.ifaces : [];
  const changes = load.status === "ok" ? load.changes : undefined;
  const hostIps = load.status === "ok" ? load.hostIps : [];

  const guarded = async (fn: () => Promise<void>) => {
    setOpError(null);
    try {
      await fn();
    } catch (e) {
      setOpError(uiError(e));
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const remove = (i: NetIface) => {
    setBusy(true);
    confirmNetDelete(
      i.iface,
      ifaceRisk(ifaces, hostIps, i.iface),
      () => guarded(async () => void (await ipc.invoke(IPC_STORAGE.netDelete, hostId, node, i.iface))),
      () => setBusy(false),
    );
  };

  // The confirmation is built from a fresh read, and main applies only the diff that was confirmed.
  const apply = async () => {
    setBusy(true);
    setOpError(null);
    let fresh: NetListResult;
    try {
      fresh = await ipc.invoke(IPC_STORAGE.netList, hostId, node);
    } catch (e) {
      setOpError(uiError(e));
      setBusy(false);
      return;
    }
    setLoad({ status: "ok", ...fresh });
    const confirmed = fresh.changes;
    if (confirmed === undefined) {
      setBusy(false);
      return;
    }
    confirmNetApply(
      node,
      confirmed,
      applyRisk(fresh.ifaces, confirmed, fresh.hostIps),
      () =>
        guarded(async () => {
          const upid: string = await ipc.invoke(IPC_STORAGE.netApply, hostId, node, confirmed);
          onTask(upid, node);
        }),
      () => setBusy(false),
    );
  };

  const revert = () => {
    setBusy(true);
    confirmNetRevert(
      node,
      () => guarded(async () => void (await ipc.invoke(IPC_STORAGE.netRevert, hostId, node))),
      () => setBusy(false),
    );
  };

  return (
    <div style={{ marginTop: 16 }}>
      <h5 style={{ margin: "0 0 8px" }}>Réseau</h5>
      {load.status === "loading" && (
        <div>
          <Spinner /> Chargement du réseau...
        </div>
      )}
      {load.status === "error" && <div style={errorStyle}>Réseau indisponible : {load.message}</div>}
      {load.status === "ok" && (
        <>
          {changes !== undefined && (
            <div style={{ border: "1px solid var(--colorWarning)", padding: 8, marginBottom: 8 }}>
              <div style={{ color: "var(--colorWarning)" }}>Changements en attente</div>
              <pre style={{ maxHeight: 200, overflow: "auto", margin: "4px 0" }}>{changes}</pre>
              <div style={{ display: "flex", gap: 8 }}>
                <Button accent label="Appliquer" disabled={busy || loading} onClick={() => void apply()} />
                <Button label="Annuler les changements" disabled={busy} onClick={revert} />
              </div>
            </div>
          )}
          <div style={{ marginBottom: 8 }}>
            <Button label="Créer" disabled={busy} onClick={() => setDialog({})} />
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Nom</th>
                <th style={cell}>Type</th>
                <th style={cell}>Adresse</th>
                <th style={cell}>Détails</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {ifaces.map((i) => (
                <tr key={`net-iface:${hostId}/${node}/${i.iface}`}>
                  <td style={cell}>{i.iface}</td>
                  <td style={cell}>{i.type}</td>
                  <td style={cell}>{[i.cidr, i.cidr6].filter(Boolean).join(", ") || "-"}</td>
                  <td style={cell}>{detail(i)}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    {EDITABLE.includes(i.type) && (
                      <Button label="Modifier" disabled={busy} onClick={() => setDialog({ existing: i })} />
                    )}
                    {REMOVABLE.includes(i.type) && (
                      <>
                        {" "}
                        <Button label="Supprimer" disabled={busy} onClick={() => remove(i)} />
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {opError !== null && <div style={errorStyle}>{opError}</div>}
      {dialog !== null && (
        <NetIfaceDialog
          key={`net-dialog:${hostId}/${node}/${dialog.existing?.iface ?? "new"}`}
          ipc={ipc}
          hostId={hostId}
          node={node}
          ifaces={ifaces}
          hostIps={hostIps}
          {...(dialog.existing !== undefined ? { existing: dialog.existing } : {})}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      )}
    </div>
  );
}
