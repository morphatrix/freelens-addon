import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { GUEST_OS, IPC } from "../../common/types";
import { isIsoPath } from "../../common/validate";
import { uiError } from "../format";
import { FormRow, UiScope } from "./ui";
import { MAX_VM_NAME, validVmName } from "./vm-dialogs";

import type { HostVisible, VmCreateRequest, VsObject } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, Dialog, Notifications } = Renderer.Component;

export interface CreateVmWizardProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
  /** Datacenter where the VM is created. */
  dcId: string;
  dcName: string;
  onClose: () => void;
  /** Opens the detail of the creation task. */
  onTask: (key: string) => void;
}

export interface CreateDraft {
  name: string;
  guestId: string;
  hostRef: string;
  datastoreRef: string;
  cpus: string;
  coresPerSocket: string;
  memoryMB: string;
  diskGB: string;
  networkRef: string;
  iso: string;
}

export const STEPS = ["Nom et système", "Hôte", "Datastore", "Matériel", "Résumé"] as const;
const MAX_CPU = 128;
const MIN_MEMORY_MB = 128;
const MAX_MEMORY_MB = 1048576;
const MAX_DISK_GB = 16384;

export const initialDraft = (): CreateDraft => ({
  name: "",
  guestId: GUEST_OS[0].id,
  hostRef: "",
  datastoreRef: "",
  cpus: "2",
  coresPerSocket: "1",
  memoryMB: "4096",
  diskGB: "20",
  networkRef: "",
  iso: "",
});

const intOf = (s: string): number | undefined => (/^\d+$/.test(s.trim()) ? Number.parseInt(s.trim(), 10) : undefined);

/** Same bounds as main: CPU 1-128 and cores per socket dividing it, memory 128 Mio-1 Tio by 4, disk 1-16384 Gio, ISO path. */
export function hardwareError(d: CreateDraft): string | undefined {
  const cpus = intOf(d.cpus);
  const cores = intOf(d.coresPerSocket);
  const mem = intOf(d.memoryMB);
  const disk = intOf(d.diskGB);
  if (cpus === undefined || cpus < 1 || cpus > MAX_CPU) return `CPU : 1 à ${MAX_CPU}`;
  if (cores === undefined || cores < 1 || cores > cpus || cpus % cores !== 0) {
    return "Cœurs par socket : doit diviser le nombre de CPU";
  }
  if (mem === undefined || mem < MIN_MEMORY_MB || mem > MAX_MEMORY_MB || mem % 4 !== 0) {
    return `Mémoire : ${MIN_MEMORY_MB} à ${MAX_MEMORY_MB} Mio, multiple de 4`;
  }
  if (disk === undefined || disk < 1 || disk > MAX_DISK_GB) return `Disque : 1 à ${MAX_DISK_GB} Gio`;
  if (d.iso.trim() !== "" && !isIsoPath(d.iso.trim())) return "ISO : attendu [datastore] chemin.iso";
  return undefined;
}

/** Why the step cannot be left; undefined when it is valid. */
export function stepError(step: number, d: CreateDraft): string | undefined {
  switch (step) {
    case 0:
      if (!validVmName(d.name)) return "Nom : 1 à 80 caractères sans caractère de contrôle";
      return GUEST_OS.some((g) => g.id === d.guestId) ? undefined : "Choisir un système invité";
    case 1:
      return d.hostRef === "" ? "Choisir un hôte" : undefined;
    case 2:
      return d.datastoreRef === "" ? "Choisir un datastore" : undefined;
    case 3:
      return hardwareError(d);
    default:
      return undefined;
  }
}

export function toRequest(d: CreateDraft): VmCreateRequest {
  return {
    name: d.name.trim(),
    guestId: d.guestId,
    hostRef: d.hostRef,
    datastoreRef: d.datastoreRef,
    cpus: Number(d.cpus),
    coresPerSocket: Number(d.coresPerSocket),
    memoryMB: Number(d.memoryMB),
    diskGB: Number(d.diskGB),
    ...(d.networkRef !== "" && { networkRef: d.networkRef }),
    ...(d.iso.trim() !== "" && { iso: d.iso.trim() }),
  };
}

function Pick({
  label,
  value,
  onChange,
  options,
  empty,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: VsObject[];
  empty?: string;
}) {
  return (
    <FormRow label={label}>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {empty !== undefined ? <option value="">{empty}</option> : <option value="">(choisir)</option>}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </FormRow>
  );
}

function Num({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <FormRow label={label}>
      <input inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} />
    </FormRow>
  );
}

/** Five steps: name and guest OS, host, datastore, hardware, summary; Next stays disabled while the step is invalid. */
export function CreateVmWizard({ store, ipc, hostId, dcId, dcName, onClose, onTask }: CreateVmWizardProps) {
  const [step, setStep] = useState(0);
  const [d, setD] = useState<CreateDraft>(initialDraft);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState<HostVisible | null>(null);
  const [visibleError, setVisibleError] = useState<string | null>(null);
  const set = (patch: Partial<CreateDraft>) => setD((cur) => ({ ...cur, ...patch }));

  // What the chosen host sees decides the datastores and networks offered.
  useEffect(() => {
    setVisible(null);
    setVisibleError(null);
    if (d.hostRef === "") return;
    let live = true;
    ipc
      .invoke(IPC.hostVisible, hostId, d.hostRef)
      .then((got: HostVisible) => {
        if (live) setVisible(got);
      })
      .catch((e: unknown) => {
        if (live) setVisibleError(uiError(e));
      });
    return () => {
      live = false;
    };
  }, [ipc, hostId, d.hostRef]);

  const hosts = store.hostsOf(dcId);
  const datastores = store.datastoresOf(dcId).filter((o) => visible?.datastores.includes(o.id) === true);
  const networks = store.networksOf(dcId).filter((o) => visible?.networks.includes(o.id) === true);
  const error = stepError(step, d);
  const nameOf = (id: string) => store.byId.get(id)?.name ?? id;
  const last = step === STEPS.length - 1;

  const submit = async () => {
    setBusy(true);
    try {
      const res: unknown = await ipc.invoke(IPC.vmCreate, hostId, dcId, toRequest(d));
      if (store.selectedHostId !== hostId) return;
      if (typeof res === "string") onTask(res);
      onClose();
    } catch (e) {
      Notifications.error(`${d.name.trim()} : ${uiError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const guest = GUEST_OS.find((g) => g.id === d.guestId)?.label ?? d.guestId;
  const summary: [string, string][] = [
    ["Datacenter", dcName],
    ["Nom", d.name.trim()],
    ["Système invité", guest],
    ["Hôte", nameOf(d.hostRef)],
    ["Datastore", nameOf(d.datastoreRef)],
    ["CPU", `${d.cpus} (${d.coresPerSocket} cœur(s) par socket)`],
    ["Mémoire", `${d.memoryMB} Mio`],
    ["Disque", `${d.diskGB} Gio, allocation dynamique`],
    ["Réseau", d.networkRef === "" ? "aucune carte" : nameOf(d.networkRef)],
    ["ISO", d.iso.trim() === "" ? "aucun" : d.iso.trim()],
  ];

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <form
          aria-label="Nouvelle VM"
          style={{ minWidth: 420, display: "flex", flexDirection: "column", gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (last && !busy) void submit();
          }}
        >
          <h3 style={{ margin: 0 }}>
            Nouvelle VM : {STEPS[step]} ({step + 1}/{STEPS.length})
          </h3>
          {step === 0 && (
            <>
              <FormRow label="Nom">
                <input value={d.name} maxLength={MAX_VM_NAME} onChange={(e) => set({ name: e.target.value })} />
              </FormRow>
              <FormRow label="Système invité">
                <select value={d.guestId} onChange={(e) => set({ guestId: e.target.value })}>
                  {GUEST_OS.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.label}
                    </option>
                  ))}
                </select>
              </FormRow>
            </>
          )}
          {step === 1 && (
            <Pick
              label="Hôte"
              value={d.hostRef}
              // A new host may not see the datastore or network already chosen.
              onChange={(v) => set({ hostRef: v, datastoreRef: "", networkRef: "" })}
              options={hosts}
            />
          )}
          {step === 2 && (
            <>
              <Pick
                label="Datastore"
                value={d.datastoreRef}
                onChange={(v) => set({ datastoreRef: v })}
                options={datastores}
              />
              {visible === null && visibleError === null && <div>Lecture des datastores de l’hôte…</div>}
              {visibleError !== null && <div style={{ color: "var(--colorError)" }}>{visibleError}</div>}
            </>
          )}
          {step === 3 && (
            <>
              <Num label="CPU" value={d.cpus} onChange={(v) => set({ cpus: v })} />
              <Num label="Cœurs par socket" value={d.coresPerSocket} onChange={(v) => set({ coresPerSocket: v })} />
              <Num label="Mémoire (Mio)" value={d.memoryMB} onChange={(v) => set({ memoryMB: v })} />
              <Num label="Disque (Gio, allocation dynamique)" value={d.diskGB} onChange={(v) => set({ diskGB: v })} />
              <Pick
                label="Réseau"
                value={d.networkRef}
                onChange={(v) => set({ networkRef: v })}
                options={networks}
                empty="(aucune carte réseau)"
              />
              <FormRow label="ISO (optionnel)">
                <input
                  placeholder="[datastore] dossier/image.iso"
                  value={d.iso}
                  onChange={(e) => set({ iso: e.target.value })}
                />
              </FormRow>
            </>
          )}
          {last && (
            <table aria-label="Résumé">
              <tbody>
                {summary.map(([k, v]) => (
                  <tr key={k}>
                    <th style={{ textAlign: "left", paddingRight: 12 }}>{k}</th>
                    <td>{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {!last && error !== undefined && step > 0 && (
            <div style={{ color: "var(--textColorSecondary)" }}>{error}</div>
          )}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <Button label="Annuler" onClick={onClose} />
            <Button label="Précédent" disabled={step === 0 || busy} onClick={() => setStep(step - 1)} />
            {last ? (
              <Button primary label="Créer" disabled={busy} onClick={() => void submit()} />
            ) : (
              <Button primary label="Suivant" disabled={error !== undefined} onClick={() => setStep(step + 1)} />
            )}
          </div>
        </form>
      </UiScope>
    </Dialog>
  );
}
