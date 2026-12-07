import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { IPC, isEvalLicense } from "../../../common/types";
import { formatDate, uiError } from "../../format";

import type { VsLicenses } from "../../../common/types";
import type { IpcLike, VsphereStore } from "../../store";

const { Button } = Renderer.Component;

const cell = { padding: "2px 8px", textAlign: "left", verticalAlign: "top" } as const;

/** « ***** » followed by the last characters of the key: the rest of the key never reaches the renderer. */
export const maskedKey = (tail: string): string => (tail === "" ? "-" : `•••••-${tail}`);

/** Remaining time of an evaluation, in days and hours. */
export function formatEvaluation(hours: number): string {
  if (hours <= 0) return "expirée";
  const d = Math.floor(hours / 24);
  const h = hours % 24;
  return d > 0 ? `${d} j ${h} h (${hours} h)` : `${h} h`;
}

/** Licenses of the vCenter, read only; keys are masked. */
export const LicensesSection = observer(({ ipc, hostId }: { store: VsphereStore; ipc: IpcLike; hostId: string }) => {
  const [data, setData] = useState<VsLicenses | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const got: VsLicenses = await ipc.invoke(IPC.licensesList, hostId);
        if (!live) return;
        if (!got || !Array.isArray(got.licenses)) throw new Error("licences illisibles");
        setData(got);
        setError(null);
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, tick]);

  if (error !== null && data === null) return <div style={{ color: "var(--colorError)" }}>{error}</div>;
  if (data === null) return <div>Chargement…</div>;

  return (
    <div style={{ marginBottom: 16 }}>
      {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <strong>Licences ({data.licenses.length})</strong>
        <Button outlined label="Actualiser" onClick={() => setTick((n) => n + 1)} />
      </div>
      {data.evaluationHours !== undefined && data.licenses.some(isEvalLicense) && (
        <div
          data-testid="evaluation"
          style={{ marginBottom: 8, color: data.evaluationHours <= 24 * 7 ? "var(--colorWarning)" : undefined }}
        >
          Période d’évaluation : {formatEvaluation(data.evaluationHours)}
        </div>
      )}
      <table style={{ width: "100%" }} data-testid="licenses-table">
        <thead>
          <tr>
            <th style={cell}>Nom</th>
            <th style={cell}>Édition</th>
            <th style={cell}>Clé</th>
            <th style={cell}>Utilisé / total</th>
            <th style={cell}>Unité</th>
            <th style={cell}>Expiration</th>
          </tr>
        </thead>
        <tbody>
          {data.licenses.map((l, i) => (
            <tr key={`${l.edition}|${l.keyTail}|${i}`} data-testid="license-row">
              <td style={cell}>{l.name}</td>
              <td style={cell}>{l.edition}</td>
              <td style={cell}>{maskedKey(l.keyTail)}</td>
              <td style={cell}>
                {isEvalLicense(l) ? "évaluation" : `${l.used ?? "-"} / ${l.total === 0 ? "-" : l.total}`}
              </td>
              <td style={cell}>{l.costUnit ?? "-"}</td>
              <td style={cell}>{l.expires ? formatDate(l.expires) : "-"}</td>
            </tr>
          ))}
          {data.licenses.length === 0 && (
            <tr>
              <td style={cell} colSpan={6}>
                Aucune licence
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
});
