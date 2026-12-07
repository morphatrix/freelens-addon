import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { IPC, SNAPSHOT_PRIVILEGE } from "../../common/types";
import { formatDate, uiError } from "../format";
import { confirmText } from "./confirm";
import { CreateSnapshotForm, RenameSnapshotForm } from "./snapshot-dialogs";
import { ItemRow, ItemTable } from "./ui";

import type { SnapshotInfo, VsObject, VsSnapshot } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, Icon, Notifications, Spinner } = Renderer.Component;

export interface SnapshotsSectionProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
  vm: VsObject;
  /** Opens the detail of the task an action started. */
  onTask: (key: string) => void;
}

type Mode = { kind: "none" } | { kind: "create" } | { kind: "rename"; snap: VsSnapshot };

const STATE_LABEL: Record<string, string> = { poweredOn: "allumée", poweredOff: "éteinte", suspended: "suspendue" };

const MAX_DESCRIPTION = 512;
const MAX_INDENT = 10;

/** Same rules as main: no CR, tabs become spaces, other control characters dropped, 512 characters at most. */
function normalizeDescription(v: string): string {
  return v
    .replace(/\r/g, "")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .slice(0, MAX_DESCRIPTION);
}

function flatten(roots: VsSnapshot[]): { snap: VsSnapshot; depth: number }[] {
  const out: { snap: VsSnapshot; depth: number }[] = [];
  const walk = (list: VsSnapshot[], depth: number) => {
    for (const s of list) {
      out.push({ snap: s, depth });
      walk(s.children, depth + 1);
    }
  };
  walk(roots, 0);
  return out;
}

/** Snapshots of a VM: read on open, after a task on the VM ends, and on demand; never in the 5 s cycle. */
export const SnapshotsSection = observer(({ store, ipc, hostId, vm, onTask }: SnapshotsSectionProps) => {
  const [info, setInfo] = useState<SnapshotInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [mode, setMode] = useState<Mode>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const got: SnapshotInfo = await ipc.invoke(IPC.snapshotList, hostId, vm.id);
        if (!live) return;
        setInfo(got);
        setError(null);
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, vm.id, tick]);

  // Tasks of this VM that reached a terminal state: the first run records those already there, later ones reload.
  const done = store.tasks
    .filter((t) => t.entityId === vm.id && (t.state === "success" || t.state === "error"))
    .map((t) => t.key)
    .sort()
    .join(",");
  useEffect(() => {
    const keys = done === "" ? [] : done.split(",");
    if (seen.current === null) {
      seen.current = new Set(keys);
      return;
    }
    const fresh = keys.filter((k) => !seen.current?.has(k));
    for (const k of fresh) seen.current.add(k);
    if (fresh.length > 0) setTick((n) => n + 1);
  }, [done]);

  const reload = () => setTick((n) => n + 1);
  const missing = (priv: string) => store.missingPrivilegeId(vm.id, priv);

  /** Runs an IPC call; a task ref opens the task, no result reloads at once. */
  const call = async (what: string, channel: string, ...args: unknown[]) => {
    setBusy(true);
    try {
      const res: unknown = await ipc.invoke(channel, hostId, vm.id, ...args);
      if (store.selectedHostId !== hostId) return;
      if (typeof res === "string") onTask(res);
      else {
        Notifications.ok(`${what} : fait`);
        reload();
      }
      setMode({ kind: "none" });
    } catch (e) {
      Notifications.error(`${vm.name} : ${uiError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const ask = (message: string, label: string, run: () => void) => confirmText(message, label, run);

  const rows = info ? flatten(info.roots) : [];
  const btn = (label: string, priv: string, onClick: () => void) => {
    const m = missing(priv);
    return (
      <Button
        accent={/^(Retirer|Supprimer|Tout supprimer|Désenregistrer)/.test(label)}
        label={label}
        disabled={busy || m !== undefined}
        title={m !== undefined ? `droit manquant : ${m}` : undefined}
        onClick={onClick}
      />
    );
  };

  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
        {btn("Créer un snapshot", SNAPSHOT_PRIVILEGE.create, () => setMode({ kind: "create" }))}
        {rows.length > 0 &&
          btn("Tout supprimer", SNAPSHOT_PRIVILEGE.remove, () =>
            ask(`Supprimer tous les snapshots de la VM « ${vm.name} » ?`, "Tout supprimer", () =>
              call("Tout supprimer", IPC.snapshotRemoveAll),
            ),
          )}
        {info?.consolidationNeeded &&
          btn("Consolider les disques", SNAPSHOT_PRIVILEGE.remove, () =>
            ask(`Consolider les disques de la VM « ${vm.name} » ?`, "Consolider", () =>
              call("Consolider", IPC.snapshotConsolidate),
            ),
          )}
        <Icon material="refresh" interactive tooltip="Rafraîchir" onClick={reload} />
      </div>
      {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
      {info === null && error === null && <Spinner />}
      {info?.consolidationNeeded && (
        <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>
          Les disques de cette VM doivent être consolidés.
        </div>
      )}
      {mode.kind === "create" && (
        <CreateSnapshotForm
          poweredOn={vm.powerState === "poweredOn"}
          toolsRunning={vm.toolsStatus === "guestToolsRunning"}
          busy={busy}
          onCancel={() => setMode({ kind: "none" })}
          onSubmit={(v) =>
            void call("Créer un snapshot", IPC.snapshotCreate, v.name, v.description, v.memory, v.quiesce)
          }
        />
      )}
      {mode.kind === "rename" && (
        <RenameSnapshotForm
          key={mode.snap.id}
          name={mode.snap.name}
          description={normalizeDescription(mode.snap.description)}
          busy={busy}
          onCancel={() => setMode({ kind: "none" })}
          onSubmit={(n, d) => void call("Renommer", IPC.snapshotRename, mode.snap.id, n, d)}
        />
      )}
      {info !== null && rows.length === 0 && error === null && (
        <div style={{ color: "var(--textColorSecondary)" }}>Aucun snapshot</div>
      )}
      {rows.length > 0 && (
        <ItemTable>
          {rows.map(({ snap, depth }) => (
            <ItemRow
              key={snap.id}
              testId={`snap-${snap.id}`}
              indent={Math.min(depth, MAX_INDENT) * 16}
              title={snap.name}
              main={
                <>
                  <b>{snap.name}</b>
                  {snap.id === info?.current && <span style={{ color: "var(--colorSuccess)" }}> (courant)</span>}
                </>
              }
              actions={
                <>
                  {btn("Revenir", SNAPSHOT_PRIVILEGE.revert, () =>
                    ask(`Revenir au snapshot « ${snap.name} » de la VM « ${vm.name} » ?`, "Revenir", () =>
                      call("Revenir", IPC.snapshotRevert, snap.id),
                    ),
                  )}
                  {btn("Renommer", SNAPSHOT_PRIVILEGE.rename, () => setMode({ kind: "rename", snap }))}
                  {btn("Supprimer", SNAPSHOT_PRIVILEGE.remove, () =>
                    ask(`Supprimer le snapshot « ${snap.name} » de la VM « ${vm.name} » ?`, "Supprimer", () =>
                      call("Supprimer", IPC.snapshotRemove, snap.id, false),
                    ),
                  )}
                  {snap.children.length > 0 &&
                    btn("Supprimer avec les enfants", SNAPSHOT_PRIVILEGE.remove, () =>
                      ask(
                        `Supprimer le snapshot « ${snap.name} » et ses enfants de la VM « ${vm.name} » ?`,
                        "Supprimer",
                        () => call("Supprimer", IPC.snapshotRemove, snap.id, true),
                      ),
                    )}
                </>
              }
            >
              <div style={{ color: "var(--textColorSecondary)", overflowWrap: "anywhere" }}>
                {formatDate(snap.createTime)}
                {STATE_LABEL[snap.state] !== undefined ? ` · VM ${STATE_LABEL[snap.state]}` : ""}
                {snap.memory ? " · avec mémoire" : ""}
                {snap.quiesced ? " · repos invité" : ""}
              </div>
              {snap.description !== "" && <div style={{ overflowWrap: "anywhere" }}>{snap.description}</div>}
            </ItemRow>
          ))}
        </ItemTable>
      )}
    </div>
  );
});
