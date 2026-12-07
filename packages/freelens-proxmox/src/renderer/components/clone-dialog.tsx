import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { uiError } from "../format";
import { cloneDraftErrors, cloneFullForced, parseIntField } from "../guest-forms";
import { confirmMigrate, destroyTyped } from "./confirm";
import { column, Errors, Field, stringOptions } from "./guest-fields";
import { UiScope } from "./ui";

import type { CloneDraft, NodeCaps, PveResource } from "../../common/types";
import type { IpcLike } from "../store";

const { Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

interface BaseProps {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

const SAME = "";

export interface CloneDialogProps extends BaseProps {
  /** Capabilities of the source node; null when unavailable (no storage or node choice then). */
  caps: NodeCaps | null;
}

export function CloneDialog({ ipc, hostId, resource: r, caps, onClose, onTask }: CloneDialogProps) {
  const [newid, setNewid] = useState("");
  const [name, setName] = useState(`${r.name}-clone`);
  // A linked clone exists only from a template.
  const [full, setFull] = useState(cloneFullForced(r));
  const [storage, setStorage] = useState(SAME);
  const [target, setTarget] = useState(SAME);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    ipc
      .invoke(IPC.nextVmid, hostId)
      .then((n: number) => current && setNewid((cur) => (cur === "" ? String(n) : cur)))
      .catch((e: unknown) => current && setError(`Prochain vmid indisponible : ${uiError(e)}`));
    return () => {
      current = false;
    };
  }, [ipc, hostId]);

  const forced = cloneFullForced(r);
  const content = r.type === "lxc" ? "rootdir" : "images";
  const storages = (caps?.storages ?? []).filter((s) => s.content.includes(content)).map((s) => s.storage);
  const nodes = (caps?.clusterNodes ?? []).filter((n) => n !== r.node);
  const draft: CloneDraft = {
    newid: parseIntField(newid),
    name,
    full: forced || full,
    ...(full && storage !== SAME ? { storage } : {}),
    ...(target !== SAME ? { target } : {}),
  };
  const errors = cloneDraftErrors(draft);
  const canRun = errors.length === 0 && !running && r.vmid !== undefined;

  const submit = async () => {
    if (!canRun || r.vmid === undefined) return;
    setRunning(true);
    setError(null);
    try {
      const upid: string = await ipc.invoke(IPC.guestClone, hostId, r.node, r.type, r.vmid, draft);
      onTask(upid, r.node);
      onClose();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Cloner {r.name}</h5>} done={onClose}>
            <WizardStep
              title="Clone"
              prevLabel="Annuler"
              nextLabel="Cloner"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                void submit();
                return false;
              }}
            >
              <div style={column}>
                <Field label="Nouvel identifiant">
                  <Input value={newid} onChange={setNewid} />
                </Field>
                <Field label={r.type === "lxc" ? "Nom d’hôte" : "Nom"}>
                  <Input value={name} onChange={setName} />
                </Field>
                <Checkbox label="Clone complet" value={full} disabled={forced} onChange={setFull} />
                {forced && (
                  <div style={{ color: "var(--textColorSecondary)" }}>
                    Clone lié possible seulement depuis un modèle
                  </div>
                )}
                {full && storages.length > 0 && (
                  <Field label="Stockage cible">
                    <Select
                      value={storage}
                      options={[{ value: SAME, label: "Par défaut" }, ...stringOptions(storages)]}
                      onChange={(o) => o && setStorage(o.value)}
                    />
                  </Field>
                )}
                {nodes.length > 0 && (
                  <Field label="Nœud cible">
                    <Select
                      value={target}
                      options={[{ value: SAME, label: `Même nœud (${r.node})` }, ...stringOptions(nodes)]}
                      onChange={(o) => o && setTarget(o.value)}
                    />
                  </Field>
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

export interface MigrateDialogProps extends BaseProps {
  nodes: string[];
}

export function MigrateDialog({ ipc, hostId, resource: r, nodes, onClose, onTask }: MigrateDialogProps) {
  const [target, setTarget] = useState(nodes[0] ?? "");
  const [online, setOnline] = useState(r.status === "running");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRun = target !== "" && !running && r.vmid !== undefined;

  const submit = () => {
    if (!canRun || r.vmid === undefined) return;
    const vmid = r.vmid;
    setRunning(true);
    setError(null);
    confirmMigrate(
      r,
      target,
      online,
      async () => {
        try {
          const upid: string = await ipc.invoke(IPC.guestMigrate, hostId, r.node, r.type, vmid, target, online);
          onTask(upid, r.node);
          onClose();
        } catch (e) {
          setError(uiError(e));
          setRunning(false);
        }
      },
      () => setRunning(false),
    );
  };

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Migrer {r.name}</h5>} done={onClose}>
            <WizardStep
              title="Migration"
              prevLabel="Annuler"
              nextLabel="Migrer"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                submit();
                return false;
              }}
            >
              <div style={column}>
                <Field label="Nœud cible">
                  <Select value={target} options={stringOptions(nodes)} onChange={(o) => o && setTarget(o.value)} />
                </Field>
                {r.status === "running" && (
                  <Checkbox
                    label={r.type === "lxc" ? "Avec redémarrage" : "Migration à chaud"}
                    value={online}
                    onChange={setOnline}
                  />
                )}
                {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}

export function DestroyDialog({ ipc, hostId, resource: r, onClose, onTask }: BaseProps) {
  const [typed, setTyped] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRun = destroyTyped(r.vmid, typed) && !running;

  const submit = async () => {
    if (!canRun || r.vmid === undefined) return;
    setRunning(true);
    setError(null);
    try {
      const upid: string = await ipc.invoke(IPC.guestDestroy, hostId, r.node, r.type, r.vmid);
      onTask(upid, r.node);
      onClose();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Supprimer {r.name}</h5>} done={onClose}>
            <WizardStep
              title="Suppression"
              prevLabel="Annuler"
              nextLabel="Supprimer"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                void submit();
                return false;
              }}
            >
              <div style={column}>
                <div style={{ color: "var(--colorWarning)" }}>
                  {r.type} {r.vmid} ({r.name}) et ses disques seront détruits. Cette opération est irréversible.
                </div>
                <Field label={`Retapez ${r.vmid} pour confirmer`}>
                  <Input value={typed} onChange={setTyped} />
                </Field>
                {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}
