import { Renderer } from "@freelensapp/extensions";
import { observable } from "mobx";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { formatBytes, uiError } from "../format";

import type { TransferEvent } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Notifications } = Renderer.Component;

/** What a transfer is, by id: main's events carry no name, the view that started it records one here. */
export const transferLabels = observable.map<string, string>();

const STATE_LABEL: Record<TransferEvent["state"], string> = {
  running: "En cours",
  done: "Terminé",
  error: "Erreur",
  cancelled: "Annulé",
};

const STATE_COLOR: Record<TransferEvent["state"], string | undefined> = {
  running: undefined,
  done: "var(--colorSuccess)",
  error: "var(--colorError)",
  cancelled: "var(--textColorSecondary)",
};

/** Percent done, undefined when the total is unknown. */
export const percentOf = (e: Pick<TransferEvent, "done" | "total">): number | undefined =>
  e.total > 0 ? Math.min(100, Math.floor((e.done / e.total) * 100)) : undefined;

const MAX_LISTED = 20;

/** Uploads and downloads of the datastore browsers, fed by the events of main; nothing is drawn without a transfer. */
export const TransfersPanel = observer(({ ipc }: { ipc: IpcLike }) => {
  const [list, setList] = useState<TransferEvent[]>([]);

  useEffect(() => {
    const off = ipc.listen(IPC.evTransfer, (_e, ev: TransferEvent) => {
      if (typeof ev !== "object" || ev === null || typeof ev.id !== "string") return;
      setList((cur) => {
        const i = cur.findIndex((t) => t.id === ev.id);
        if (i < 0) return [ev, ...cur].slice(0, MAX_LISTED);
        const next = cur.slice();
        next[i] = ev;
        return next;
      });
    });
    return off;
  }, [ipc]);

  if (list.length === 0) return null;

  const cancel = (id: string) => {
    ipc.invoke(IPC.transferCancel, id).catch((e: unknown) => Notifications.error(uiError(e)));
  };

  return (
    <div aria-label="Transferts" style={{ marginTop: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <b>Transferts</b>
        <Button
          label="Effacer les terminés"
          disabled={!list.some((t) => t.state !== "running")}
          onClick={() => setList((cur) => cur.filter((t) => t.state === "running"))}
        />
      </div>
      {list.map((t) => {
        const pct = percentOf(t);
        return (
          <div key={t.id} data-testid={`transfer-${t.id}`} style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <span style={{ flex: 2, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
              {transferLabels.get(t.id) ?? "Transfert"}
            </span>
            <span style={{ flex: 1, color: STATE_COLOR[t.state] }}>
              {STATE_LABEL[t.state]}
              {t.state === "running" && pct !== undefined ? ` ${pct} %` : ""}
            </span>
            <span style={{ flex: 1 }}>
              {formatBytes(t.done)}
              {t.total > 0 ? ` / ${formatBytes(t.total)}` : ""}
            </span>
            {t.state === "running" && <Button label="Annuler" onClick={() => cancel(t.id)} />}
            {t.error !== undefined && <span style={{ flex: 2, color: "var(--colorError)" }}>{uiError(t.error)}</span>}
          </div>
        );
      })}
    </div>
  );
});
