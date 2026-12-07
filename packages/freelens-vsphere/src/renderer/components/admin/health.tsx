import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { IPC } from "../../../common/types";
import { uiError } from "../../format";

import type { VsObject } from "../../../common/types";
import type { IpcLike, VsphereStore } from "../../store";

const { Button } = Renderer.Component;

const cell = { padding: "2px 8px", textAlign: "left", verticalAlign: "top" } as const;
const ORDER = ["red", "yellow", "green", "gray"] as const;
const LABEL: Record<string, string> = { red: "Rouge", yellow: "Jaune", green: "Vert", gray: "Inconnu" };
const COLOR: Record<string, string> = {
  red: "var(--colorError)",
  yellow: "var(--colorWarning)",
  green: "var(--colorSuccess)",
  gray: "var(--textColorSecondary)",
};

const statusOf = (o: VsObject): string => (o.overallStatus && o.overallStatus in LABEL ? o.overallStatus : "gray");

/** Counts per color and the objects that are red or yellow. */
export function summarize(objects: readonly VsObject[]): { counts: Record<string, number>; bad: VsObject[] } {
  const counts: Record<string, number> = { red: 0, yellow: 0, green: 0, gray: 0 };
  const bad: VsObject[] = [];
  for (const o of objects) {
    const s = statusOf(o);
    counts[s] = (counts[s] ?? 0) + 1;
    if (s === "red" || s === "yellow") bad.push(o);
  }
  bad.sort((a, b) => ORDER.indexOf(statusOf(a) as never) - ORDER.indexOf(statusOf(b) as never));
  return { counts, bad };
}

const Group = ({ title, objects }: { title: string; objects: VsObject[] }) => {
  const { counts, bad } = summarize(objects);
  return (
    <div style={{ marginBottom: 12 }} data-testid={`health-${title}`}>
      <strong>
        {title} ({objects.length})
      </strong>
      <div style={{ display: "flex", gap: 12, margin: "4px 0" }}>
        {ORDER.map((c) => (
          <span key={c} style={{ color: COLOR[c] }}>
            {LABEL[c]} : {counts[c]}
          </span>
        ))}
      </div>
      {bad.length > 0 && (
        <table>
          <tbody>
            {bad.map((o) => (
              <tr key={o.id} data-testid="health-bad">
                <td style={{ ...cell, color: COLOR[statusOf(o)] }}>{LABEL[statusOf(o)]}</td>
                <td style={cell}>{o.name}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};

/** Overall status of the vCenter (root folder), hosts and datastores from the inventory already loaded. */
export const HealthSection = observer(
  ({ store, ipc, hostId }: { store: VsphereStore; ipc: IpcLike; hostId: string }) => {
    const [root, setRoot] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);

    useEffect(() => {
      let live = true;
      void (async () => {
        try {
          const st: string = await ipc.invoke(IPC.healthRoot, hostId);
          if (!live) return;
          setRoot(typeof st === "string" ? st : "gray");
          setError(null);
        } catch (e) {
          if (live) setError(uiError(e));
        }
      })();
      return () => {
        live = false;
      };
    }, [ipc, hostId, tick]);

    const hosts = store.objects.filter((o) => o.kind === "host");
    const datastores = store.objects.filter((o) => o.kind === "datastore");
    return (
      <div style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <strong>Santé</strong>
          <Button outlined label="Actualiser" onClick={() => setTick((n) => n + 1)} />
        </div>
        {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
        {root !== null && (
          <div data-testid="health-root" style={{ marginBottom: 12, color: COLOR[root] }}>
            État global du vCenter : {LABEL[root] ?? "Inconnu"}
          </div>
        )}
        <Group title="Hôtes" objects={hosts} />
        <Group title="Datastores" objects={datastores} />
      </div>
    );
  },
);
