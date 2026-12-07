import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC_STORAGE } from "../../common/ipc-storage";
import { uiError } from "../format";
import { canonicalIp, ifaceRisk } from "../storage-view";
import { hostWarning } from "./confirm";
import { column, Errors, Field } from "./guest-fields";
import { UiScope } from "./ui";

import type { BondMode, NetDraft, NetIface, NetUpdateDraft } from "../../common/network";
import type { IpcLike } from "../store";

const { Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

export interface NetIfaceDialogProps {
  ipc: IpcLike;
  hostId: string;
  node: string;
  ifaces: NetIface[];
  /** IPs of the host address of the connection. */
  hostIps: string[];
  /** The interface to edit; undefined to create one. */
  existing?: NetIface;
  onClose: () => void;
  /** Called once the change is stored (pending until applied). */
  onDone: () => void;
}

const TYPES: { value: NetDraft["type"]; label: string }[] = [
  { value: "bridge", label: "Bridge" },
  { value: "vlan", label: "VLAN" },
  { value: "bond", label: "Bond" },
];
const BOND_MODES: { value: BondMode; label: string }[] = (
  ["active-backup", "802.3ad", "balance-rr", "balance-xor", "broadcast", "balance-tlb", "balance-alb"] as BondMode[]
).map((m) => ({ value: m, label: m }));

export function NetIfaceDialog({ ipc, hostId, node, ifaces, hostIps, existing, onClose, onDone }: NetIfaceDialogProps) {
  const editing = existing !== undefined;
  const [type, setType] = useState<NetUpdateDraft["type"]>((existing?.type as NetUpdateDraft["type"]) ?? "bridge");
  const [name, setName] = useState(existing?.iface ?? "");
  const [autostart, setAutostart] = useState(existing?.autostart ?? true);
  // Create: one address field, IPv4 or IPv6. Edit: both families, each cleared on its own.
  const [cidr, setCidr] = useState(editing ? (existing.cidr ?? "") : "");
  const [gateway, setGateway] = useState(editing ? (existing.gateway ?? "") : "");
  const [cidr6, setCidr6] = useState(existing?.cidr6 ?? "");
  const [gateway6, setGateway6] = useState(existing?.gateway6 ?? "");
  const [ports, setPorts] = useState(existing?.bridgePorts ?? "");
  const [vlanAware, setVlanAware] = useState(existing?.bridgeVlanAware ?? false);
  const [vlanId, setVlanId] = useState(existing?.vlanId !== undefined ? String(existing.vlanId) : "");
  const [rawDev, setRawDev] = useState(existing?.vlanRawDevice ?? "");
  const [slaves, setSlaves] = useState(existing?.slaves ?? "");
  const [bondMode, setBondMode] = useState<BondMode>((existing?.bondMode as BondMode | undefined) ?? "active-backup");
  // An edited bond that had no mode keeps none unless the user picks one.
  const [bondTouched, setBondTouched] = useState(!editing || existing.bondMode !== undefined);
  const [mtu, setMtu] = useState(existing?.mtu !== undefined ? String(existing.mtu) : "");
  const [comments, setComments] = useState(existing?.comments ?? "");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft = (): NetUpdateDraft => {
    const d: NetUpdateDraft = { iface: name.trim(), type, autostart };
    if (cidr.trim() !== "") d.cidr = cidr.trim();
    if (gateway.trim() !== "") d.gateway = gateway.trim();
    if (editing) {
      d.dualStack = true;
      if (cidr6.trim() !== "") d.cidr6 = cidr6.trim();
      if (gateway6.trim() !== "") d.gateway6 = gateway6.trim();
    }
    if (type === "bridge") {
      if (ports.trim() !== "") d.bridgePorts = ports.trim();
      if (vlanAware) d.bridgeVlanAware = true;
    }
    if (type === "vlan") {
      if (vlanId.trim() !== "") d.vlanId = Number(vlanId);
      if (rawDev.trim() !== "") d.vlanRawDevice = rawDev.trim();
    }
    if (type === "bond") {
      if (slaves.trim() !== "") d.slaves = slaves.trim();
      if (bondTouched) d.bondMode = bondMode;
    }
    if (mtu.trim() !== "") d.mtu = Number(mtu);
    if (comments.trim() !== "") d.comments = comments.trim();
    return d;
  };

  const canRun = name.trim() !== "" && !running;
  const submit = async () => {
    if (!canRun) return;
    setRunning(true);
    setError(null);
    try {
      await ipc.invoke(editing ? IPC_STORAGE.netUpdate : IPC_STORAGE.netCreate, hostId, node, draft());
      onDone();
      onClose();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };

  const addressChanged =
    editing &&
    (canonicalIp(cidr.trim()) !== canonicalIp(existing.cidr) ||
      canonicalIp(cidr6.trim()) !== canonicalIp(existing.cidr6));
  const risk = editing ? ifaceRisk(ifaces, hostIps, existing.iface, addressChanged) : { warn: false, reason: "" };
  const known = ifaces.map((i) => i.iface).filter((n) => n !== name);
  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 520, maxWidth: "90vw" }}>
          <Wizard
            header={<h5 style={{ margin: 0 }}>{editing ? `Modifier ${existing.iface}` : "Créer une interface"}</h5>}
            done={onClose}
          >
            <WizardStep
              title="Interface"
              prevLabel="Annuler"
              nextLabel={editing ? "Enregistrer" : "Créer"}
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                void submit();
                return false;
              }}
            >
              <div style={column}>
                {!editing && (
                  <Field label="Type">
                    <Select value={type} options={TYPES} onChange={(o) => o && setType(o.value)} />
                  </Field>
                )}
                <Field label="Nom">
                  <Input
                    value={name}
                    disabled={editing}
                    onChange={setName}
                    placeholder={type === "bridge" ? "vmbr1" : type === "bond" ? "bond0" : "eno1.100"}
                  />
                </Field>
                <Checkbox label="Démarrage automatique" value={autostart} onChange={setAutostart} />
                <Field label={editing ? "Adresse IPv4 (CIDR)" : "Adresse (CIDR)"}>
                  <Input value={cidr} onChange={setCidr} placeholder="10.0.0.10/24" />
                </Field>
                <Field label={editing ? "Passerelle IPv4" : "Passerelle"}>
                  <Input value={gateway} onChange={setGateway} />
                </Field>
                {editing && (
                  <>
                    <Field label="Adresse IPv6 (CIDR)">
                      <Input value={cidr6} onChange={setCidr6} placeholder="fd00::2/64" />
                    </Field>
                    <Field label="Passerelle IPv6">
                      <Input value={gateway6} onChange={setGateway6} />
                    </Field>
                  </>
                )}
                {type === "bridge" && (
                  <>
                    <Field label="Ports du bridge (séparés par des espaces)">
                      <Input value={ports} onChange={setPorts} placeholder="eno1" />
                    </Field>
                    <Checkbox label="Compatible VLAN" value={vlanAware} onChange={setVlanAware} />
                  </>
                )}
                {type === "vlan" && (
                  <>
                    <Field label="Identifiant VLAN">
                      <Input value={vlanId} onChange={setVlanId} />
                    </Field>
                    <Field label="Périphérique">
                      <Input value={rawDev} onChange={setRawDev} placeholder="eno1" />
                    </Field>
                  </>
                )}
                {type === "bond" && (
                  <>
                    <Field label="Esclaves (séparés par des espaces)">
                      <Input value={slaves} onChange={setSlaves} placeholder="eno1 eno2" />
                    </Field>
                    <Field label="Mode">
                      <Select
                        value={bondMode}
                        options={BOND_MODES}
                        onChange={(o) => {
                          if (!o) return;
                          setBondMode(o.value);
                          setBondTouched(true);
                        }}
                      />
                    </Field>
                  </>
                )}
                <Field label="MTU">
                  <Input value={mtu} onChange={setMtu} placeholder="Facultatif" />
                </Field>
                <Field label="Commentaire">
                  <Input value={comments} onChange={setComments} placeholder="Facultatif" />
                </Field>
                <div style={{ color: "var(--textColorSecondary)" }}>
                  Interfaces connues : {known.join(", ") || "aucune"}. Le changement reste en attente jusqu’à «
                  Appliquer ».
                </div>
                {risk.warn && <div style={{ color: "var(--colorWarning)" }}>{hostWarning(risk)}</div>}
                <Errors list={error === null ? [] : [error]} />
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}
