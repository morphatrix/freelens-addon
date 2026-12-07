import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { IPC, NET_PRIVILEGE } from "../../common/types";
import { uiError } from "../format";
import { confirmText } from "./confirm";

import type { DvsInfo, HostNetwork, VsObject } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, Notifications } = Renderer.Component;

const MAX_NAME = 80;
const TRUNK = 4095;
const cell = { padding: "2px 8px", textAlign: "left", verticalAlign: "top" } as const;
const fieldStyle = { display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 } as const;

/** VLAN as shown: 4095 is the trunk of an ESXi standard port group (all VLANs). */
export const vlanLabel = (id: number): string =>
  id === TRUNK ? "4095 (trunk, tous les VLAN)" : id === 0 ? "0 (aucun)" : String(id);

const speedLabel = (mb: number | undefined): string =>
  mb === undefined ? "lien coupé" : mb >= 1000 ? `${mb / 1000} Gbit/s` : `${mb} Mbit/s`;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const NAME_ERROR = "nom de groupe de ports invalide, 1 à 80 caractères, sans espace en début ni en fin";
const validName = (n: string): boolean => n.length > 0 && n.length <= MAX_NAME && n === n.trim() && !CONTROL.test(n);
const validVlan = (v: string): boolean => /^\d{1,4}$/.test(v) && Number(v) <= TRUNK;

interface FormValues {
  name: string;
  vswitch: string;
  vlan: number;
}

function PortgroupForm({
  initial,
  switches,
  taken,
  renameLocked,
  busy,
  onSubmit,
  onCancel,
}: {
  initial: { name: string; vswitch: string; vlan: number } | null;
  switches: string[];
  /** Names of the other port groups of the host. */
  taken: string[];
  renameLocked: boolean;
  busy: boolean;
  onSubmit: (v: FormValues) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [vswitch, setVswitch] = useState(initial?.vswitch ?? switches[0] ?? "");
  const [vlan, setVlan] = useState(String(initial?.vlan ?? 0));
  const dup = taken.includes(name);
  const ok = validName(name) && !dup && validVlan(vlan) && vswitch !== "";
  return (
    <form
      aria-label={initial ? "Modifier le groupe de ports" : "Ajouter un groupe de ports"}
      style={{ marginBottom: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit({ name, vswitch, vlan: Number(vlan) });
      }}
    >
      <label style={fieldStyle}>
        Nom
        <input
          value={name}
          maxLength={MAX_NAME}
          disabled={renameLocked}
          title={renameLocked ? "Groupe utilisé : le renommer casserait ses connexions" : undefined}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {name !== "" && !validName(name) && <div style={{ color: "var(--colorError)" }}>{NAME_ERROR}</div>}
      {dup && <div style={{ color: "var(--colorError)" }}>Un groupe de ports porte déjà ce nom</div>}
      <label style={fieldStyle}>
        Commutateur virtuel
        <select value={vswitch} disabled={initial !== null} onChange={(e) => setVswitch(e.target.value)}>
          {switches.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label style={fieldStyle}>
        VLAN (0 à 4095, 4095 = trunk)
        <input value={vlan} inputMode="numeric" onChange={(e) => setVlan(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          {initial ? "Enregistrer" : "Ajouter"}
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

export interface HostNetworkSectionProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
  host: VsObject;
}

type Mode = { kind: "none" } | { kind: "add" } | { kind: "edit"; name: string };

/** Standard networking of an ESXi host: switches, port groups (add, edit, remove), physical and VMkernel NICs. */
export const HostNetworkSection = observer(({ store, ipc, hostId, host }: HostNetworkSectionProps) => {
  const [net, setNet] = useState<HostNetwork | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [mode, setMode] = useState<Mode>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const got: HostNetwork = await ipc.invoke(IPC.hostNetwork, hostId, host.id);
        if (!live) return;
        if (typeof got !== "object" || got === null || !Array.isArray(got.portgroups))
          throw new Error("réseau illisible");
        setNet(got);
        setError(null);
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, host.id, tick]);

  const missing = store.missingPrivilegeId(host.id, NET_PRIVILEGE);
  const title = missing !== undefined ? `droit manquant : ${missing}` : undefined;

  /** One change at a time: a confirmation dialog stays open while another action runs. */
  const run = async (what: string, channel: string, ...args: unknown[]) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await ipc.invoke(channel, hostId, host.id, ...args);
      if (store.selectedHostId !== hostId) return;
      Notifications.ok(`${host.name} : ${what}`);
      setMode({ kind: "none" });
      setTick((n) => n + 1);
    } catch (e) {
      Notifications.error(`${host.name} : ${uiError(e)}`);
      // The groups may have changed meanwhile: show what the host really holds.
      setTick((n) => n + 1);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const remove = (name: string) =>
    confirmText(`Supprimer le groupe de ports « ${name} » de l’hôte « ${host.name} » ?`, "Supprimer", () =>
      run(`groupe de ports « ${name} » supprimé`, IPC.portgroupRemove, name),
    );

  const update = (g: HostNetwork["portgroups"][number], v: FormValues) => {
    const go = (confirmVmk: boolean) =>
      run(`groupe de ports « ${g.name} » modifié`, IPC.portgroupUpdate, g.name, v.name, v.vlan, confirmVmk);
    if (v.vlan === g.vlanId) return void go(false);
    const vmks = g.usedBy.filter((u) => !u.startsWith("VM "));
    const vms = g.usedBy.filter((u) => u.startsWith("VM "));
    if (vmks.length === 0 && vms.length === 0) return void go(false);
    const parts: string[] = [];
    if (vmks.length > 0) {
      const nics = net?.vmknics.filter((k) => vmks.includes(k.device)) ?? [];
      const strong = (net?.vmknics.length ?? 0) <= 1 || nics.some((k) => k.ip !== undefined && k.ip === host.name);
      parts.push(
        `${strong ? "ATTENTION, cette carte porte la gestion de l’hôte : " : ""}le VLAN change pour ${vmks.join(", ")} : l’hôte peut perdre la connexion au vCenter, sans retour arrière automatique.`,
      );
    }
    if (vms.length > 0) parts.push(`Les VM connectées changent de VLAN : ${vms.join(", ")}.`);
    confirmText(`${parts.join(" ")} Passer « ${g.name} » au VLAN ${v.vlan} ?`, "Changer le VLAN", () =>
      go(vmks.length > 0),
    );
  };

  const editing = mode.kind === "edit" ? net?.portgroups.find((g) => g.name === mode.name) : undefined;

  if (error !== null && net === null) return <div style={{ color: "var(--colorError)" }}>{error}</div>;
  if (net === null) return <div>Chargement…</div>;

  return (
    <div style={{ marginBottom: 16 }}>
      {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
      <strong>Commutateurs virtuels</strong>
      <table style={{ marginBottom: 8, width: "100%" }}>
        <thead>
          <tr>
            <th style={cell}>Nom</th>
            <th style={cell}>MTU</th>
            <th style={cell}>Liaisons montantes</th>
          </tr>
        </thead>
        <tbody>
          {net.vswitches.map((v) => (
            <tr key={v.name} data-testid={`vsw-${v.name}`}>
              <td style={cell}>{v.name}</td>
              <td style={cell}>{v.mtu ?? "-"}</td>
              <td style={cell}>{v.pnics.length > 0 ? v.pnics.join(", ") : "aucune"}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
        <strong>Groupes de ports</strong>
        <Button
          outlined
          label="Ajouter"
          disabled={busy || missing !== undefined || net.vswitches.length === 0}
          title={title}
          onClick={() => setMode({ kind: "add" })}
        />
      </div>
      {mode.kind === "add" && (
        <PortgroupForm
          initial={null}
          switches={net.vswitches.map((v) => v.name)}
          taken={net.portgroups.map((g) => g.name)}
          renameLocked={false}
          busy={busy}
          onSubmit={(v) =>
            void run(`groupe de ports « ${v.name} » ajouté`, IPC.portgroupAdd, v.name, v.vswitch, v.vlan)
          }
          onCancel={() => setMode({ kind: "none" })}
        />
      )}
      {mode.kind === "edit" && editing && (
        <PortgroupForm
          key={editing.name}
          initial={{ name: editing.name, vswitch: editing.vswitch, vlan: editing.vlanId }}
          switches={net.vswitches.map((v) => v.name)}
          taken={net.portgroups.filter((g) => g.name !== editing.name).map((g) => g.name)}
          renameLocked={editing.usedBy.length > 0}
          busy={busy}
          onSubmit={(v) => update(editing, v)}
          onCancel={() => setMode({ kind: "none" })}
        />
      )}
      <table style={{ marginBottom: 8, width: "100%" }}>
        <thead>
          <tr>
            <th style={cell}>Nom</th>
            <th style={cell}>VLAN</th>
            <th style={cell}>Commutateur</th>
            <th style={cell}>Utilisé par</th>
            <th style={cell} />
          </tr>
        </thead>
        <tbody>
          {net.portgroups.map((g) => (
            <tr key={g.name} data-testid={`pg-${g.name}`}>
              <td style={cell}>{g.name}</td>
              <td style={cell}>{vlanLabel(g.vlanId)}</td>
              <td style={cell}>{g.vswitch}</td>
              <td style={cell}>{g.usedBy.length > 0 ? g.usedBy.join(", ") : "-"}</td>
              <td style={{ ...cell, whiteSpace: "nowrap" }}>
                <Button
                  outlined
                  label="Modifier"
                  disabled={busy || missing !== undefined}
                  title={title}
                  onClick={() => setMode({ kind: "edit", name: g.name })}
                />
                <Button
                  accent
                  label="Supprimer"
                  disabled={busy || missing !== undefined || g.usedBy.length > 0}
                  title={title ?? (g.usedBy.length > 0 ? `utilisé par : ${g.usedBy.join(", ")}` : undefined)}
                  onClick={() => remove(g.name)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <strong>Cartes réseau physiques</strong>
      <table style={{ marginBottom: 8, width: "100%" }}>
        <thead>
          <tr>
            <th style={cell}>Carte</th>
            <th style={cell}>MAC</th>
            <th style={cell}>Débit</th>
          </tr>
        </thead>
        <tbody>
          {net.pnics.map((p) => (
            <tr key={p.device} data-testid={`pnic-${p.device}`}>
              <td style={cell}>{p.device}</td>
              <td style={cell}>{p.mac}</td>
              <td style={cell}>{speedLabel(p.speedMb)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <strong>Cartes VMkernel</strong>
      <table style={{ width: "100%" }}>
        <thead>
          <tr>
            <th style={cell}>Carte</th>
            <th style={cell}>Groupe de ports</th>
            <th style={cell}>IP</th>
            <th style={cell}>MAC</th>
          </tr>
        </thead>
        <tbody>
          {net.vmknics.map((k) => (
            <tr key={k.device} data-testid={`vmk-${k.device}`}>
              <td style={cell}>{k.device}</td>
              <td style={cell}>{k.portgroup}</td>
              <td style={cell}>{k.ip ?? "-"}</td>
              <td style={cell}>{k.mac}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

/** VLAN, switch and connected VMs of a Network or a distributed portgroup. Read on open. */
export function NetworkInfoSection({ ipc, hostId, net }: { ipc: IpcLike; hostId: string; net: VsObject }) {
  const [info, setInfo] = useState<DvsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setInfo(null);
    setError(null);
    void (async () => {
      try {
        const got: DvsInfo = await ipc.invoke(IPC.dvsInfo, hostId, net.id);
        if (!live) return;
        if (typeof got !== "object" || got === null || !Array.isArray(got.vms)) throw new Error("réseau illisible");
        setInfo(got);
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, net.id]);

  if (error !== null) return <div style={{ color: "var(--colorError)" }}>{error}</div>;
  if (info === null) return <div>Chargement…</div>;
  return (
    <div style={{ marginBottom: 16 }}>
      {info.distributed && <div>VLAN : {info.vlan ?? "-"}</div>}
      {info.distributed && (
        <div>
          Commutateur : {info.switchName ?? "-"}
          {info.maxMtu !== undefined ? ` (MTU max ${info.maxMtu})` : ""}
        </div>
      )}
      {info.uplink === true && <div>Groupe de liaisons montantes : non proposé aux VM</div>}
      <div>
        VM connectées ({info.vms.length}) : {info.vms.length > 0 ? info.vms.join(", ") : "aucune"}
      </div>
    </div>
  );
}
