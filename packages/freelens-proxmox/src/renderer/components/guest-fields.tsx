import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { errorMessage } from "../format";

import type { NodeCaps } from "../../common/types";
import type { IpcLike } from "../store";

const { Dialog, Select, Spinner, Wizard, WizardStep } = Renderer.Component;

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ color: "var(--textColorSecondary)" }}>{label}</span>
      {children}
    </label>
  );
}

export const Errors = ({ list }: { list: string[] }) =>
  list.length === 0 ? null : (
    <div style={{ color: "var(--colorError)" }}>
      {list.map((m) => (
        <div key={`error:${m}`}>{m}</div>
      ))}
    </div>
  );

export const column = { display: "flex", flexDirection: "column", gap: 12 } as const;

export interface GateProps {
  ipc: IpcLike;
  hostId: string;
  title: string;
  /** Online nodes of the host. */
  nodes: string[];
  /** Node chosen by the context (selected resource, only node), skipping the node step. */
  defaultNode: string | undefined;
  onClose: () => void;
  children: (node: string, caps: NodeCaps, vmid: number) => React.ReactNode;
}

/** Chooses the node when the context does not, then loads its capabilities and the next free vmid. */
export function CreateGate({ ipc, hostId, title, nodes, defaultNode, onClose, children }: GateProps) {
  const [node, setNode] = useState<string | undefined>(defaultNode);
  const [pick, setPick] = useState(nodes[0] ?? "");
  const [data, setData] = useState<{ caps: NodeCaps; vmid: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (node === undefined) return;
    // A response of a superseded request (dialog closed, StrictMode rerun) is ignored.
    let current = true;
    setData(null);
    setError(null);
    Promise.all([ipc.invoke(IPC.nodeCaps, hostId, node), ipc.invoke(IPC.nextVmid, hostId)])
      .then(([caps, vmid]: [NodeCaps, number]) => current && setData({ caps, vmid }))
      .catch((e: unknown) => current && setError(errorMessage(e)));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node]);

  if (node !== undefined && data !== null) return <>{children(node, data.caps, data.vmid)}</>;
  return (
    <Dialog isOpen close={onClose} modal>
      <div style={{ width: 480, maxWidth: "90vw" }}>
        <Wizard header={<h5 style={{ margin: 0 }}>{title}</h5>} done={onClose}>
          <WizardStep
            title="Nœud"
            prevLabel="Annuler"
            nextLabel="Suivant"
            disabledNext={node !== undefined || pick === ""}
            next={() => {
              setNode(pick);
              return false;
            }}
          >
            <div style={column}>
              {node === undefined ? (
                <Field label="Nœud">
                  <Select
                    value={pick}
                    options={nodes.map((n) => ({ value: n, label: n }))}
                    onChange={(o) => o && setPick(o.value)}
                  />
                </Field>
              ) : error === null ? (
                <div>
                  <Spinner /> Chargement des capacités du nœud...
                </div>
              ) : (
                <div style={{ color: "var(--colorError)" }}>
                  Nœud {node} indisponible : {error}
                </div>
              )}
            </div>
          </WizardStep>
        </Wizard>
      </div>
    </Dialog>
  );
}

/** Options of a Select from plain strings. */
export const stringOptions = (list: string[]) => list.map((v) => ({ value: v, label: v }));
