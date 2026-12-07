import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC } from "../../common/types";
import { uiError } from "../format";
import { defaultVmDraft, parseIntField, vmDraftErrors } from "../guest-forms";
import { CreateGate, column, Errors, Field, stringOptions } from "./guest-fields";
import { UiScope } from "./ui";

import type { NodeCaps, VmDraft } from "../../common/types";
import type { IpcLike } from "../store";

const { Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

export interface CreateWizardProps {
  ipc: IpcLike;
  hostId: string;
  nodes: string[];
  defaultNode: string | undefined;
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

const OSTYPES: { value: string; label: string }[] = [
  { value: "l26", label: "Linux 2.6 - 6.x" },
  { value: "l24", label: "Linux 2.4" },
  { value: "win11", label: "Windows 11 / 2022 / 2025" },
  { value: "win10", label: "Windows 10 / 2016 / 2019" },
  { value: "win8", label: "Windows 8 / 2012" },
  { value: "win7", label: "Windows 7 / 2008 R2" },
  { value: "wvista", label: "Windows Vista / 2008" },
  { value: "w2k3", label: "Windows 2003" },
  { value: "w2k", label: "Windows 2000" },
  { value: "wxp", label: "Windows XP" },
  { value: "solaris", label: "Solaris" },
  { value: "other", label: "Autre" },
];
const NO_ISO = "";

interface Form {
  vmid: string;
  name: string;
  ostype: string;
  iso: string;
  storage: string;
  gib: string;
  sockets: string;
  cores: string;
  cpu: string;
  memory: string;
  balloon: string;
  bridge: string;
  vlan: string;
  start: boolean;
}

const optional = (text: string): number | undefined => (text.trim() === "" ? undefined : parseIntField(text));

function toDraft(f: Form, base: VmDraft): VmDraft {
  const balloon = optional(f.balloon);
  const vlan = optional(f.vlan);
  return {
    ...base,
    vmid: parseIntField(f.vmid),
    name: f.name,
    ostype: f.ostype,
    ...(f.iso !== NO_ISO ? { iso: f.iso } : {}),
    disk: { storage: f.storage, gib: parseIntField(f.gib) },
    cores: parseIntField(f.cores),
    sockets: parseIntField(f.sockets),
    cpu: f.cpu,
    memory: parseIntField(f.memory),
    ...(balloon !== undefined ? { balloon } : {}),
    bridge: f.bridge,
    ...(vlan !== undefined ? { vlan } : {}),
    start: f.start,
  };
}

interface VmFormProps extends Omit<CreateWizardProps, "nodes" | "defaultNode"> {
  node: string;
  caps: NodeCaps;
  vmid: number;
}

function VmForm({ ipc, hostId, node, caps, vmid, onClose, onTask }: VmFormProps) {
  const base = defaultVmDraft(vmid, caps);
  const [f, setF] = useState<Form>({
    vmid: String(vmid),
    name: "",
    ostype: base.ostype,
    iso: NO_ISO,
    storage: base.disk.storage,
    gib: String(base.disk.gib),
    sockets: String(base.sockets),
    cores: String(base.cores),
    cpu: base.cpu,
    memory: String(base.memory),
    balloon: "",
    bridge: base.bridge,
    vlan: "",
    start: base.start,
  });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((cur) => ({ ...cur, [k]: v }));

  const draft = toDraft(f, base);
  const errors = vmDraftErrors(draft, caps);
  const images = caps.storages.filter((s) => s.content.includes("images")).map((s) => s.storage);
  const cpuModels = [...new Set(["host", ...caps.cpuModels])].sort((a, b) => a.localeCompare(b));

  const submit = async () => {
    if (errors.length > 0 || running) return;
    setRunning(true);
    setError(null);
    try {
      const upid: string = await ipc.invoke(IPC.vmCreate, hostId, node, draft);
      onTask(upid, node);
      onClose();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };

  const text = (label: string, k: keyof Form) => (
    <Field label={label}>
      <Input value={f[k] as string} onChange={(v) => set(k, v as never)} />
    </Field>
  );

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 520, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Créer une VM sur {node}</h5>} done={onClose}>
            <WizardStep title="Général" prevLabel="Annuler">
              <div style={column}>
                {text("Identifiant", "vmid")}
                {text("Nom", "name")}
              </div>
            </WizardStep>
            <WizardStep title="OS">
              <div style={column}>
                <Field label="Type de système">
                  <Select value={f.ostype} options={OSTYPES} onChange={(o) => o && set("ostype", o.value)} />
                </Field>
                <Field label="Image ISO">
                  <Select
                    value={f.iso}
                    options={[{ value: NO_ISO, label: "Aucune" }, ...stringOptions(caps.isos)]}
                    onChange={(o) => o && set("iso", o.value)}
                  />
                </Field>
              </div>
            </WizardStep>
            <WizardStep title="Disque">
              <div style={column}>
                <Field label="Stockage">
                  <Select
                    value={f.storage}
                    options={stringOptions(images)}
                    onChange={(o) => o && set("storage", o.value)}
                  />
                </Field>
                {images.length === 0 && (
                  <div style={{ color: "var(--colorError)" }}>Aucun stockage pour les images disque sur ce nœud.</div>
                )}
                {text("Taille (Gio)", "gib")}
              </div>
            </WizardStep>
            <WizardStep title="CPU">
              <div style={column}>
                {text("Sockets", "sockets")}
                {text("Cœurs", "cores")}
                <Field label="Modèle">
                  <Select value={f.cpu} options={stringOptions(cpuModels)} onChange={(o) => o && set("cpu", o.value)} />
                </Field>
              </div>
            </WizardStep>
            <WizardStep title="Mémoire">
              <div style={column}>
                {text("Mémoire (Mio)", "memory")}
                {text("Ballooning minimum (Mio, optionnel)", "balloon")}
              </div>
            </WizardStep>
            <WizardStep title="Réseau">
              <div style={column}>
                <Field label="Pont">
                  <Select
                    value={f.bridge}
                    options={stringOptions(caps.bridges)}
                    onChange={(o) => o && set("bridge", o.value)}
                  />
                </Field>
                {text("VLAN (optionnel)", "vlan")}
              </div>
            </WizardStep>
            <WizardStep
              title="Confirmation"
              nextLabel="Créer"
              disabledNext={errors.length > 0 || running}
              waiting={running}
              next={() => {
                void submit();
                // The dialog closes itself once the task is started.
                return false;
              }}
            >
              <div style={column}>
                <div>
                  VM {f.vmid} ({f.name || "sans nom"}) sur {node} : {f.sockets} socket(s) x {f.cores} cœur(s), {f.cpu},{" "}
                  {f.memory} Mio, disque {f.gib} Gio sur {f.storage}, pont {f.bridge}
                  {f.vlan !== "" ? ` (VLAN ${f.vlan})` : ""}, ISO {f.iso === NO_ISO ? "aucune" : f.iso}.
                </div>
                <Checkbox label="Démarrer après création" value={f.start} onChange={(v) => set("start", v)} />
                <Errors list={errors} />
                {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}

export function CreateVmWizard({ nodes, defaultNode, ...rest }: CreateWizardProps) {
  return (
    <CreateGate
      ipc={rest.ipc}
      hostId={rest.hostId}
      title="Créer une VM"
      nodes={nodes}
      defaultNode={defaultNode}
      onClose={rest.onClose}
    >
      {(node, caps, vmid) => <VmForm key={`vm:${node}`} {...rest} node={node} caps={caps} vmid={vmid} />}
    </CreateGate>
  );
}
