import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { IPC, VM_PRIVILEGE } from "../../common/types";
import { isIsoPath } from "../../common/validate";
import { uiError } from "../format";
import { confirmText } from "./confirm";
import { IsoPicker } from "./datastore-browser";
import { FormActions, FormRow, ItemRow, ItemTable } from "./ui";

import type { ReactNode } from "react";

import type { VmCdrom, VmChange, VmDisk, VmHardware, VmNic, VsObject } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, Notifications } = Renderer.Component;

export interface VmHardwareSectionProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
  vm: VsObject;
  /** Opens the detail of the task an action started. */
  onTask: (key: string) => void;
}

type Mode =
  | { k: "none" }
  | { k: "cpu" }
  | { k: "mem" }
  | { k: "grow"; key: number }
  | { k: "addDisk" }
  | { k: "nicNet"; key: number }
  | { k: "addNic" }
  | { k: "iso"; key: number };

const KB_PER_GB = 1048576;
const MAX_CPU = 128;
const MIN_MEM = 128;
const MAX_MEM = 1048576;
const MAX_DISK_GB = 16384;

const isInt = (n: number) => Number.isInteger(n);
/** Same rules as main: 1 to 128 vCPU, cores per socket 0 (auto) or a divisor of the count. */
export const validCpu = (n: number, cores: number): boolean =>
  isInt(n) && isInt(cores) && n >= 1 && n <= MAX_CPU && (cores === 0 || (cores >= 1 && cores <= n && n % cores === 0));
/** Same rules as main: 128 MiB to 1 TiB, multiple of 4. */
export const validMemory = (mb: number): boolean => isInt(mb) && mb >= MIN_MEM && mb <= MAX_MEM && mb % 4 === 0;

const gib = (kb: number): string => {
  const g = kb / KB_PER_GB;
  return `${Number.isInteger(g) ? g : g.toFixed(1)} Gio`;
};

const addRowStyle = { margin: "4px 0 8px" } as const;
const titleStyle = { fontWeight: "bold", margin: "12px 0 4px" } as const;

function MiniForm({
  label,
  ok,
  busy,
  submitLabel,
  onSubmit,
  onCancel,
  children,
}: {
  label: string;
  ok: boolean;
  busy: boolean;
  submitLabel: string;
  onSubmit: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <form
      aria-label={label}
      style={{ marginBottom: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit();
      }}
    >
      {children}
      <FormActions>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
        <button type="submit" disabled={!ok || busy}>
          {submitLabel}
        </button>
      </FormActions>
    </form>
  );
}

function NumberField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <FormRow label={label}>
      <input inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} />
    </FormRow>
  );
}

const num = (s: string): number => (s.trim() === "" ? Number.NaN : Number(s));
/** Cores per socket field: the word auto stands for 0. */
const coresOf = (s: string): number => (s.trim().toLowerCase() === "auto" ? 0 : num(s));
const coresText = (n: number): string => (n === 0 ? "auto" : String(n));

/** Message of the disk removal confirmation: the checkbox changes the text and the choice is read back through `choice`. */
function DiskRemoveMessage({ label, choice }: { label: string; choice: { deleteFile: boolean } }) {
  const [del, setDel] = useState(false);
  return (
    <div style={{ maxWidth: 480 }}>
      <div>
        {del
          ? `Retirer le disque « ${label} » et supprimer son fichier du datastore ? Les données seront perdues.`
          : `Retirer le disque « ${label} » de la VM ? Le fichier reste sur le datastore.`}
      </div>
      <label style={{ display: "block", marginTop: 8 }}>
        <input
          type="checkbox"
          checked={del}
          onChange={(e) => {
            choice.deleteFile = e.target.checked;
            setDel(e.target.checked);
          }}
        />{" "}
        supprimer aussi le fichier
      </label>
    </div>
  );
}

/** Editable hardware of a VM: CPU, memory, disks, network cards and CD; read on open and after a task on the VM ends. */
export const VmHardwareSection = observer(({ store, ipc, hostId, vm, onTask }: VmHardwareSectionProps) => {
  const [hw, setHw] = useState<VmHardware | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [mode, setMode] = useState<Mode>({ k: "none" });
  const [busy, setBusy] = useState(false);
  const seen = useRef<Set<string> | null>(null);
  const busyRef = useRef(false);
  const [f1, setF1] = useState("");
  const [f2, setF2] = useState("");
  const [browsing, setBrowsing] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const got: VmHardware = await ipc.invoke(IPC.vmHardware, hostId, vm.id);
        if (!live) return;
        if (typeof got !== "object" || got === null || !Array.isArray(got.disks)) throw new Error("matériel illisible");
        setHw(got);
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

  const open = (m: Mode, a = "", b = "") => {
    setF1(a);
    setF2(b);
    setBrowsing(false);
    setMode(m);
  };
  const close = () => setMode({ k: "none" });

  const apply = async (what: string, change: VmChange): Promise<void> => {
    // A confirmation dialog stays open while another change runs: its callback must not start a second one.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res: unknown = await ipc.invoke(IPC.vmReconfigure, hostId, vm.id, change);
      if (store.selectedHostId !== hostId) return;
      if (typeof res === "string") onTask(res);
      else {
        Notifications.ok(`${vm.name} : ${what} fait`);
        setTick((n) => n + 1);
      }
      close();
    } catch (e) {
      Notifications.error(`${vm.name} : ${uiError(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const btn = (label: string, priv: string, onClick: () => void, off?: string) => {
    const m = store.missingPrivilegeId(vm.id, priv);
    const reason = hw?.template === true ? "modèle : convertir en VM d’abord" : off;
    return (
      <Button
        accent={/^(Retirer|Supprimer|Tout supprimer|Désenregistrer)/.test(label)}
        label={label}
        disabled={busy || m !== undefined || reason !== undefined}
        title={m !== undefined ? `droit manquant : ${m}` : reason}
        onClick={onClick}
      />
    );
  };

  if (hw === null) {
    return (
      <div style={{ marginBottom: 16, color: error !== null ? "var(--colorError)" : undefined }}>
        {error ?? "Lecture du matériel…"}
      </div>
    );
  }

  const nicNetworks = store.networksOf(vm.id);
  const coldOnly = (hot: boolean) => (hw.poweredOn && !hot ? "à chaud : désactivé" : undefined);
  const cpuOff = coldOnly(hw.cpuHotAdd);
  const memOff = coldOnly(hw.memoryHotAdd);

  const removeDisk = (d: VmDisk) => {
    const choice = { deleteFile: false };
    Renderer.Component.ConfirmDialog.open({
      message: <DiskRemoveMessage label={d.label} choice={choice} />,
      labelOk: "Retirer",
      labelCancel: "Annuler",
      ok: () => apply("Retirer le disque", { kind: "diskRemove", key: d.key, deleteFile: choice.deleteFile }),
    });
  };
  const hotReason = (cur: number, next: number, what: string): string | undefined =>
    hw.poweredOn && Number.isFinite(next) && next < cur ? `${what} : réduction impossible à chaud` : undefined;
  const cpuHint =
    mode.k === "cpu" && hw.poweredOn
      ? (hotReason(hw.numCPU, num(f1), "vCPU") ??
        (coresOf(f2) !== hw.coresPerSocket ? "cœurs par socket : modification impossible à chaud" : undefined))
      : undefined;
  const memHint = mode.k === "mem" ? hotReason(hw.memoryMB, num(f1), "Mémoire") : undefined;
  const removeNic = (n: VmNic) =>
    confirmText(`Retirer la carte réseau « ${n.label} » de la VM « ${vm.name} » ?`, "Retirer", () =>
      apply("Retirer la carte réseau", { kind: "nicRemove", key: n.key }),
    );

  const diskForm = (title: string, min: number, submitLabel: string, send: (gb: number) => void) => {
    const n = num(f1);
    return (
      <MiniForm
        label={title}
        ok={isInt(n) && n >= min && n <= MAX_DISK_GB}
        busy={busy}
        submitLabel={submitLabel}
        onSubmit={() => send(n)}
        onCancel={close}
      >
        <NumberField label={`Taille (Gio), ${min} au minimum`} value={f1} onChange={setF1} />
      </MiniForm>
    );
  };

  const netForm = (title: string, current: string | undefined, send: (ref: string) => void) => (
    <MiniForm
      label={title}
      ok={f1 !== "" && f1 !== current}
      busy={busy}
      submitLabel="Appliquer"
      onSubmit={() => send(f1)}
      onCancel={close}
    >
      <FormRow label="Réseau">
        <select value={f1} onChange={(e) => setF1(e.target.value)}>
          <option value="">Choisir un réseau</option>
          {nicNetworks.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
              {o.netKind === "distributed" ? " (distribué)" : ""}
            </option>
          ))}
        </select>
      </FormRow>
    </MiniForm>
  );

  const muted = (t: string) => <span style={{ color: "var(--textColorSecondary)" }}>{t}</span>;

  const cd = (c: VmCdrom) => (
    <ItemRow
      key={c.key}
      main={
        <>
          {c.label} : {c.iso ?? "aucun"}
        </>
      }
      title={`${c.label} : ${c.iso ?? "aucun"}`}
      actions={
        <>
          {btn("Monter un ISO", VM_PRIVILEGE.setCdMedia, () => open({ k: "iso", key: c.key }, c.iso ?? ""))}
          {c.iso !== undefined &&
            btn("Éjecter", VM_PRIVILEGE.setCdMedia, () => void apply("Éjecter", { kind: "cdEject", key: c.key }))}
        </>
      }
    >
      {hw.poweredOn && muted("VM allumée : l’invité peut verrouiller le lecteur")}
      {mode.k === "iso" && mode.key === c.key && (
        <MiniForm
          label="Monter un ISO"
          ok={isIsoPath(f1.trim())}
          busy={busy}
          submitLabel="Monter"
          onSubmit={() => void apply("Monter l’ISO", { kind: "cdIso", key: c.key, iso: f1.trim() })}
          onCancel={close}
        >
          <FormRow label="Chemin de l’ISO">
            <input placeholder="[datastore] chemin/fichier.iso" value={f1} onChange={(e) => setF1(e.target.value)} />
          </FormRow>
          {f1.trim() !== "" && !isIsoPath(f1.trim()) && (
            <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>
              Chemin refusé : il doit être de la forme [datastore] dossier/fichier.iso, sans « .. » ni caractère de
              contrôle.
            </div>
          )}
          <div style={{ marginBottom: 8 }}>
            <button type="button" disabled={busy} onClick={() => setBrowsing((b) => !b)}>
              {browsing ? "Fermer le navigateur" : "Parcourir…"}
            </button>
          </div>
          {browsing && (
            <IsoPicker
              ipc={ipc}
              hostId={hostId}
              hostRef={vm.host}
              datastores={store.byId}
              onPick={(iso) => {
                setF1(iso);
                setBrowsing(false);
              }}
            />
          )}
        </MiniForm>
      )}
    </ItemRow>
  );

  return (
    <div style={{ marginBottom: 16 }}>
      {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
      {hw.question !== undefined && (
        <div role="alert" style={{ color: "var(--colorWarning)", marginBottom: 8 }}>
          La VM attend une réponse : {hw.question.text}
          {hw.question.choices.length > 0 ? ` (${hw.question.choices.join(" / ")})` : ""} ; répondez dans le vSphere
          Client.
        </div>
      )}
      <ItemTable>
        <ItemRow
          main={
            <>
              CPU : {hw.numCPU} vCPU (
              {hw.coresPerSocket === 0
                ? "cœurs par socket : auto"
                : `${hw.coresPerSocket} cœur${hw.coresPerSocket > 1 ? "s" : ""} par socket`}
              )
            </>
          }
          actions={
            <>
              {cpuOff !== undefined && muted(cpuOff)}
              {btn(
                "Modifier le CPU",
                VM_PRIVILEGE.cpu,
                () => open({ k: "cpu" }, String(hw.numCPU), coresText(hw.coresPerSocket)),
                cpuOff,
              )}
            </>
          }
        >
          {mode.k === "cpu" && (
            <MiniForm
              label="Modifier le CPU"
              ok={
                validCpu(num(f1), coresOf(f2)) &&
                cpuHint === undefined &&
                (num(f1) !== hw.numCPU || coresOf(f2) !== hw.coresPerSocket)
              }
              busy={busy}
              submitLabel="Appliquer"
              onSubmit={() => void apply("CPU", { kind: "cpu", numCPU: num(f1), coresPerSocket: coresOf(f2) })}
              onCancel={close}
            >
              <NumberField label="vCPU (1 à 128)" value={f1} onChange={setF1} />
              <NumberField label="Cœurs par socket (diviseur du nombre de vCPU, ou auto)" value={f2} onChange={setF2} />
              {cpuHint !== undefined && <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>{cpuHint}</div>}
            </MiniForm>
          )}
        </ItemRow>
        <ItemRow
          main={<>Mémoire : {hw.memoryMB} Mio</>}
          actions={
            <>
              {memOff !== undefined && muted(memOff)}
              {btn("Modifier la mémoire", VM_PRIVILEGE.memory, () => open({ k: "mem" }, String(hw.memoryMB)), memOff)}
            </>
          }
        >
          {mode.k === "mem" && (
            <MiniForm
              label="Modifier la mémoire"
              ok={validMemory(num(f1)) && memHint === undefined && num(f1) !== hw.memoryMB}
              busy={busy}
              submitLabel="Appliquer"
              onSubmit={() => void apply("Mémoire", { kind: "memory", memoryMB: num(f1) })}
              onCancel={close}
            >
              <NumberField label="Mémoire (Mio, multiple de 4, 128 à 1048576)" value={f1} onChange={setF1} />
              {memHint !== undefined && <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>{memHint}</div>}
            </MiniForm>
          )}
        </ItemRow>
      </ItemTable>

      <div style={titleStyle}>Disques</div>
      {hw.disks.length === 0 && muted("Aucun disque")}
      {hw.disks.length > 0 && (
        <ItemTable>
          {hw.disks.map((d) => (
            <ItemRow
              key={d.key}
              main={
                <>
                  {d.label} : {gib(d.capacityKB)} ({d.fileName})
                </>
              }
              title={`${d.label} : ${gib(d.capacityKB)} (${d.fileName})`}
              actions={
                <>
                  {btn(
                    "Agrandir",
                    VM_PRIVILEGE.diskExtend,
                    () => open({ k: "grow", key: d.key }, String(Math.floor(d.capacityKB / KB_PER_GB) + 1)),
                    d.hasSnapshots ? "disque avec snapshots : supprimer les snapshots d’abord" : undefined,
                  )}
                  {btn("Retirer", VM_PRIVILEGE.diskRemove, () => removeDisk(d))}
                </>
              }
            >
              {mode.k === "grow" &&
                mode.key === d.key &&
                diskForm(
                  `Agrandir ${d.label}`,
                  Math.floor(d.capacityKB / KB_PER_GB) + 1,
                  "Agrandir",
                  (gb) => void apply("Agrandir le disque", { kind: "diskGrow", key: d.key, capacityGB: gb }),
                )}
            </ItemRow>
          ))}
        </ItemTable>
      )}
      <div style={addRowStyle}>
        {btn("+ Ajouter un disque", VM_PRIVILEGE.diskAdd, () => open({ k: "addDisk" }, "10"))}
      </div>
      {mode.k === "addDisk" &&
        diskForm(
          "Ajouter un disque",
          1,
          "Ajouter",
          (gb) => void apply("Ajouter un disque", { kind: "diskAdd", capacityGB: gb }),
        )}

      <div style={titleStyle}>Cartes réseau</div>
      {hw.nics.length === 0 && muted("Aucune carte réseau")}
      {hw.nics.length > 0 && (
        <ItemTable>
          {hw.nics.map((n) => (
            <ItemRow
              key={n.key}
              main={
                <>
                  {n.label} : {n.network.name} ({n.connected ? "connectée" : "déconnectée"})
                </>
              }
              title={`${n.label} : ${n.network.name} (${n.connected ? "connectée" : "déconnectée"})`}
              actions={
                <>
                  {btn("Changer de réseau", VM_PRIVILEGE.deviceEdit, () =>
                    open({ k: "nicNet", key: n.key }, n.network.ref),
                  )}
                  {btn("Retirer", VM_PRIVILEGE.deviceAddRemove, () => removeNic(n))}
                </>
              }
            >
              {mode.k === "nicNet" &&
                mode.key === n.key &&
                netForm(
                  `Changer le réseau de ${n.label}`,
                  n.network.ref,
                  (ref) => void apply("Changer de réseau", { kind: "nicNetwork", key: n.key, network: ref }),
                )}
            </ItemRow>
          ))}
        </ItemTable>
      )}
      <div style={addRowStyle}>
        {btn("+ Ajouter une carte réseau", VM_PRIVILEGE.deviceAddRemove, () => open({ k: "addNic" }))}
      </div>
      {mode.k === "addNic" &&
        netForm(
          "Ajouter une carte réseau",
          undefined,
          (ref) => void apply("Ajouter une carte réseau", { kind: "nicAdd", network: ref }),
        )}

      <div style={titleStyle}>Lecteur CD</div>
      {hw.cdroms.length === 0 && muted("Aucun lecteur CD")}
      {hw.cdroms.length > 0 && <ItemTable>{hw.cdroms.map(cd)}</ItemTable>}
    </div>
  );
});
