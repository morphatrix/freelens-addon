import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC } from "../../common/types";
import { uiError } from "../format";
import { ctDraftErrors, defaultCtDraft, parseIntField } from "../guest-forms";
import { CreateGate, column, Errors, Field, stringOptions } from "./guest-fields";
import { UiScope } from "./ui";

import type { CtDraft, NodeCaps } from "../../common/types";
import type { CreateWizardProps } from "./create-vm-wizard";

const { Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

interface Form {
  vmid: string;
  hostname: string;
  sshKeys: string;
  template: string;
  storage: string;
  gib: string;
  cores: string;
  memory: string;
  swap: string;
  bridge: string;
  vlan: string;
  dhcp: boolean;
  ip: string;
  gw: string;
  unprivileged: boolean;
  nesting: boolean;
  start: boolean;
}

const optional = (text: string): number | undefined => (text.trim() === "" ? undefined : parseIntField(text));

function toDraft(f: Form, password: string): CtDraft {
  const vlan = optional(f.vlan);
  return {
    vmid: parseIntField(f.vmid),
    hostname: f.hostname,
    template: f.template,
    rootfs: { storage: f.storage, gib: parseIntField(f.gib) },
    cores: parseIntField(f.cores),
    memory: parseIntField(f.memory),
    swap: parseIntField(f.swap),
    bridge: f.bridge,
    ...(vlan !== undefined ? { vlan } : {}),
    ip: f.dhcp ? "dhcp" : f.ip.trim(),
    ...(!f.dhcp && f.gw.trim() !== "" ? { gw: f.gw.trim() } : {}),
    unprivileged: f.unprivileged,
    nesting: f.nesting,
    ...(password !== "" ? { password } : {}),
    ...(f.sshKeys.trim() !== "" ? { sshKeys: f.sshKeys.trim() } : {}),
    start: f.start,
  };
}

interface CtFormProps extends Omit<CreateWizardProps, "nodes" | "defaultNode"> {
  node: string;
  caps: NodeCaps;
  vmid: number;
}

function CtForm({ ipc, hostId, node, caps, vmid, onClose, onTask }: CtFormProps) {
  const base = defaultCtDraft(vmid, caps);
  const [f, setF] = useState<Form>({
    vmid: String(vmid),
    hostname: "",
    sshKeys: "",
    template: base.template,
    storage: base.rootfs.storage,
    gib: String(base.rootfs.gib),
    cores: String(base.cores),
    memory: String(base.memory),
    swap: String(base.swap),
    bridge: base.bridge,
    vlan: "",
    dhcp: true,
    ip: "",
    gw: "",
    unprivileged: base.unprivileged,
    nesting: base.nesting,
    start: base.start,
  });
  // The root password lives here only: kept across a failed submit so that a retry sends the same one; cleared on success, gone with the component on close.
  const [password, setPassword] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((cur) => ({ ...cur, [k]: v }));

  const errors = ctDraftErrors(toDraft(f, password), caps);
  const rootdir = caps.storages.filter((s) => s.content.includes("rootdir")).map((s) => s.storage);

  const submit = async () => {
    if (errors.length > 0 || running) return;
    const draft = toDraft(f, password);
    setRunning(true);
    setError(null);
    try {
      const upid: string = await ipc.invoke(IPC.ctCreate, hostId, node, draft);
      setPassword("");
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
          <Wizard header={<h5 style={{ margin: 0 }}>Créer un CT sur {node}</h5>} done={onClose}>
            <WizardStep title="Général" prevLabel="Annuler">
              <div style={column}>
                {text("Identifiant", "vmid")}
                {text("Nom d’hôte", "hostname")}
                <Field label="Mot de passe root (optionnel)">
                  <Input type="password" value={password} onChange={setPassword} />
                </Field>
                <Field label="Clés SSH publiques (une par ligne, optionnel)">
                  <Input multiLine rows={3} value={f.sshKeys} onChange={(v) => set("sshKeys", v)} />
                </Field>
              </div>
            </WizardStep>
            <WizardStep title="Modèle">
              <div style={column}>
                <Field label="Template">
                  <Select
                    value={f.template}
                    options={stringOptions(caps.templates)}
                    onChange={(o) => o && set("template", o.value)}
                  />
                </Field>
                {caps.templates.length === 0 && (
                  <div style={{ color: "var(--colorError)" }}>
                    Aucun template de conteneur sur ce nœud (téléchargement en 0.5).
                  </div>
                )}
              </div>
            </WizardStep>
            <WizardStep title="Disque">
              <div style={column}>
                <Field label="Stockage">
                  <Select
                    value={f.storage}
                    options={stringOptions(rootdir)}
                    onChange={(o) => o && set("storage", o.value)}
                  />
                </Field>
                {rootdir.length === 0 && (
                  <div style={{ color: "var(--colorError)" }}>Aucun stockage pour les conteneurs sur ce nœud.</div>
                )}
                {text("Taille (Gio)", "gib")}
              </div>
            </WizardStep>
            <WizardStep title="CPU">
              <div style={column}>{text("Cœurs", "cores")}</div>
            </WizardStep>
            <WizardStep title="Mémoire">
              <div style={column}>
                {text("Mémoire (Mio)", "memory")}
                {text("Swap (Mio)", "swap")}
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
                <Checkbox label="DHCP" value={f.dhcp} onChange={(v) => set("dhcp", v)} />
                {!f.dhcp && text("Adresse IPv4 avec préfixe (10.0.0.5/24)", "ip")}
                {!f.dhcp && text("Passerelle (optionnel)", "gw")}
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
                  CT {f.vmid} ({f.hostname || "sans nom"}) sur {node} : {f.template}, {f.cores} cœur(s), {f.memory} Mio,
                  swap {f.swap} Mio, disque {f.gib} Gio sur {f.storage}, pont {f.bridge}
                  {f.vlan !== "" ? ` (VLAN ${f.vlan})` : ""}, {f.dhcp ? "DHCP" : f.ip}.
                </div>
                <Checkbox label="Non privilégié" value={f.unprivileged} onChange={(v) => set("unprivileged", v)} />
                <Checkbox label="Nesting" value={f.nesting} onChange={(v) => set("nesting", v)} />
                <Checkbox label="Démarrer après création" value={f.start} onChange={(v) => set("start", v)} />
                {password === "" && f.sshKeys.trim() === "" && (
                  <div style={{ color: "var(--colorWarning)" }}>
                    Aucun mot de passe ni clé SSH : connexion root impossible sauf par la console
                  </div>
                )}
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

export function CreateCtWizard({ nodes, defaultNode, ...rest }: CreateWizardProps) {
  return (
    <CreateGate
      ipc={rest.ipc}
      hostId={rest.hostId}
      title="Créer un CT"
      nodes={nodes}
      defaultNode={defaultNode}
      onClose={rest.onClose}
    >
      {(node, caps, vmid) => <CtForm key={`ct:${node}`} {...rest} node={node} caps={caps} vmid={vmid} />}
    </CreateGate>
  );
}
