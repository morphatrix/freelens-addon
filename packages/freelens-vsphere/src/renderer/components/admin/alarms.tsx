import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ALARM_PRIVILEGE, IPC } from "../../../common/types";
import { formatDate, uiError } from "../../format";
import { confirmText } from "../confirm";

import type { Privileges, VsAlarm } from "../../../common/types";
import type { IpcLike, VsphereStore } from "../../store";

const { Button, Notifications } = Renderer.Component;

const PAGE = 200;
const MAX_PRIV_ENTITIES = 500;
const cell = { padding: "2px 8px", textAlign: "left", verticalAlign: "top" } as const;

export const STATUS_LABEL: Record<VsAlarm["status"], string> = {
  red: "Critique",
  yellow: "Avertissement",
  gray: "Inconnu",
};
export const STATUS_COLOR: Record<string, string> = {
  red: "var(--colorError)",
  yellow: "var(--colorWarning)",
  gray: "var(--textColorSecondary)",
  green: "var(--colorSuccess)",
};

/** Alarms whose name, object or status label contains the filter. */
export function filterAlarms(list: readonly VsAlarm[], query: string): VsAlarm[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...list];
  return list.filter(
    (a) =>
      a.alarmName.toLowerCase().includes(q) ||
      a.entityName.toLowerCase().includes(q) ||
      STATUS_LABEL[a.status].toLowerCase().includes(q),
  );
}

/**
 * Alarms triggered on the vCenter and its descendants. The privileges are read on the object of each alarm.
 * Read on demand with the refresh button: no polling.
 */
export const AlarmsSection = observer(
  ({ store, ipc, hostId }: { store: VsphereStore; ipc: IpcLike; hostId: string }) => {
    const [alarms, setAlarms] = useState<VsAlarm[] | null>(null);
    const [privs, setPrivs] = useState<Privileges>({});
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const [query, setQuery] = useState("");
    const [limit, setLimit] = useState(PAGE);
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);

    useEffect(() => {
      let live = true;
      void (async () => {
        try {
          const list: VsAlarm[] = await ipc.invoke(IPC.alarmsTriggered, hostId);
          if (!live) return;
          if (!Array.isArray(list)) throw new Error("alarmes illisibles");
          setAlarms(list);
          setError(null);
          try {
            const ids = [...new Set(list.map((a) => a.entity))].slice(0, MAX_PRIV_ENTITIES);
            const got: Privileges = ids.length > 0 ? await ipc.invoke(IPC.privileges, hostId, ids) : {};
            if (live) setPrivs(got ?? {});
          } catch {
            // Unknown privileges leave the actions offered; main still refuses what is not granted.
          }
        } catch (e) {
          if (live) setError(uiError(e));
        }
      })();
      return () => {
        live = false;
      };
    }, [ipc, hostId, tick]);

    const rows = useMemo(() => filterAlarms(alarms ?? [], query), [alarms, query]);
    const missing = (a: VsAlarm, priv: string): string | undefined =>
      privs[a.entity]?.[priv] === false ? `droit manquant : ${priv}` : undefined;

    const run = async (what: string, channel: string, a: VsAlarm) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        await ipc.invoke(channel, hostId, a.alarm, a.entity);
        if (store.selectedHostId !== hostId) return;
        Notifications.ok(what);
      } catch (e) {
        Notifications.error(uiError(e));
      } finally {
        busyRef.current = false;
        setBusy(false);
        setTick((n) => n + 1);
      }
    };

    const reset = (a: VsAlarm) =>
      confirmText(
        `Remettre au vert l’alarme « ${a.alarmName} » sur « ${a.entityName} » ? Elle se redéclenchera si la condition persiste.`,
        "Remettre au vert",
        () => void run(`Alarme « ${a.alarmName} » remise au vert`, IPC.alarmReset, a),
      );

    if (error !== null && alarms === null) return <div style={{ color: "var(--colorError)" }}>{error}</div>;
    if (alarms === null) return <div>Chargement…</div>;

    const shown = rows.slice(0, limit);
    return (
      <div style={{ marginBottom: 16 }}>
        {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
          <strong>
            Alarmes déclenchées ({rows.length}/{alarms.length})
          </strong>
          <input
            aria-label="Filtrer les alarmes"
            placeholder="Filtrer : alarme, objet, état"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(PAGE);
            }}
          />
          <Button outlined label="Actualiser" disabled={busy} onClick={() => setTick((n) => n + 1)} />
        </div>
        <table style={{ width: "100%", marginBottom: 12 }} data-testid="alarms-table">
          <thead>
            <tr>
              <th style={cell}>État</th>
              <th style={cell}>Alarme</th>
              <th style={cell}>Objet</th>
              <th style={cell}>Depuis</th>
              <th style={cell}>Acquittée</th>
              <th style={cell} />
            </tr>
          </thead>
          <tbody>
            {shown.map((a) => {
              const noAck = missing(a, ALARM_PRIVILEGE.acknowledge);
              const noReset = missing(a, ALARM_PRIVILEGE.setStatus);
              return (
                <tr key={`${a.key}|${a.entity}`} data-testid="alarm-row">
                  <td style={{ ...cell, color: STATUS_COLOR[a.status] }}>{STATUS_LABEL[a.status]}</td>
                  <td style={cell}>{a.alarmName}</td>
                  <td style={cell}>{a.entityName}</td>
                  <td style={cell}>{formatDate(a.time)}</td>
                  <td style={cell}>{a.acknowledged ? "oui" : "non"}</td>
                  <td style={cell}>
                    <span style={{ display: "inline-flex", gap: 4 }}>
                      <Button
                        outlined
                        label="Acquitter"
                        disabled={busy || a.acknowledged || noAck !== undefined}
                        title={noAck}
                        onClick={() => void run(`Alarme « ${a.alarmName} » acquittée`, IPC.alarmAcknowledge, a)}
                      />
                      <Button
                        outlined
                        label="Remettre au vert"
                        disabled={busy || noReset !== undefined}
                        title={noReset}
                        onClick={() => reset(a)}
                      />
                    </span>
                  </td>
                </tr>
              );
            })}
            {shown.length === 0 && (
              <tr>
                <td style={cell} colSpan={6}>
                  Aucune alarme déclenchée
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {rows.length > shown.length && (
          <Button
            outlined
            label={`Afficher plus (${rows.length - shown.length})`}
            onClick={() => setLimit((n) => n + PAGE)}
          />
        )}
      </div>
    );
  },
);
