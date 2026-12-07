import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { IPC } from "../../common/types";
import { formatBytes, uiError } from "../format";
import { clearFinishedTransfers, transfersList } from "../transfers-store";

import type { TransferEvent } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Notifications } = Renderer.Component;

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

/** Uploads and downloads of the datastore browsers, from the store fed by the extension; nothing is drawn without one. */
export const TransfersPanel = observer(({ ipc }: { ipc: IpcLike }) => {
  const list = transfersList();

  if (list.length === 0) return null;

  const cancel = (id: string) => {
    ipc.invoke(IPC.transferCancel, id).catch((e: unknown) => Notifications.error(uiError(e)));
  };

  return (
    <div aria-label="Transferts" style={{ marginTop: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <b>Transferts</b>
        <Button
          outlined
          label="Effacer les terminés"
          disabled={!list.some((t) => t.state !== "running")}
          onClick={() => clearFinishedTransfers()}
        />
      </div>
      {list.map((t) => {
        const pct = percentOf(t);
        return (
          <div key={t.id} data-testid={`transfer-${t.id}`} style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <span style={{ flex: 2, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{t.name}</span>
            <span style={{ flex: 1, color: STATE_COLOR[t.state] }}>
              {STATE_LABEL[t.state]}
              {t.state === "running" && pct !== undefined ? ` ${pct} %` : ""}
            </span>
            <span style={{ flex: 1 }}>
              {formatBytes(t.done)}
              {t.total > 0 ? ` / ${formatBytes(t.total)}` : ""}
            </span>
            {t.state === "running" && <Button outlined label="Annuler" onClick={() => cancel(t.id)} />}
            {t.error !== undefined && <span style={{ flex: 2, color: "var(--colorError)" }}>{uiError(t.error)}</span>}
          </div>
        );
      })}
    </div>
  );
});
