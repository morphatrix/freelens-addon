import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import { filterLines, stripJournalCursors } from "../../node-view";
import { LoadView, useLoad } from "./access-shared";

import type { AdminTabProps } from "./admin-page";

const { Button, Input } = Renderer.Component;

const PAGE = 200;
const MAX = 5000;

/** Journal of a node: last N entries, "Plus" asks for more; the text filter applies to the loaded lines only. */
export function JournalView({ p, node }: { p: AdminTabProps; node: string }) {
  const [count, setCount] = useState(PAGE);
  const [filter, setFilter] = useState("");
  const { load, reload } = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.nodeJournal, p.hostId, node, { lastentries: count }) as Promise<string[]>,
    [p.hostId, node, count],
  );
  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
        <div style={{ flex: 1 }}>
          <Input placeholder="Filtrer les lignes chargées" value={filter} onChange={setFilter} />
        </div>
        <Button outlined label="Actualiser" onClick={reload} />
        <Button outlined label="Plus" disabled={count >= MAX} onClick={() => setCount((c) => Math.min(MAX, c * 2))} />
      </div>
      <LoadView load={load}>
        {(lines) => {
          const logLines = stripJournalCursors(lines);
          const shown = filterLines(logLines, filter);
          return (
            <>
              <div style={{ color: "var(--textColorSecondary)", marginBottom: 4 }}>
                {shown.length} / {logLines.length} lignes chargées
              </div>
              <pre
                style={{
                  maxHeight: 420,
                  overflow: "auto",
                  margin: 0,
                  padding: 8,
                  fontSize: 12,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-all",
                }}
              >
                {shown.join("\n")}
              </pre>
            </>
          );
        }}
      </LoadView>
    </div>
  );
}
