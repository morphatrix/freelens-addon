import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC_STORAGE } from "../../common/ipc-storage";
import { uiError } from "../format";
import { column, Errors, Field, stringOptions } from "./guest-fields";
import { UiScope } from "./ui";

import type { AplEntry } from "../../common/storage-content";
import type { IpcLike } from "../store";

const { Dialog, Input, Select, Spinner, Wizard, WizardStep } = Renderer.Component;

export interface TemplatesDialogProps {
  ipc: IpcLike;
  hostId: string;
  node: string;
  /** Storage preselected, when it holds vztmpl. */
  storage: string;
  /** Storages of the node with vztmpl content. */
  storages: string[];
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

export function TemplatesDialog({ ipc, hostId, node, storage, storages, onClose, onTask }: TemplatesDialogProps) {
  const [list, setList] = useState<AplEntry[] | null>(null);
  const [filter, setFilter] = useState("");
  const [template, setTemplate] = useState("");
  const [target, setTarget] = useState(storages.includes(storage) ? storage : (storages[0] ?? ""));
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    ipc
      .invoke(IPC_STORAGE.aplList, hostId, node)
      .then((l: AplEntry[]) => current && setList(l))
      .catch((e: unknown) => current && setError(uiError(e)));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node]);

  const needle = filter.trim().toLowerCase();
  const shown = (list ?? []).filter(
    (e) => needle === "" || `${e.template} ${e.headline} ${e.os}`.toLowerCase().includes(needle),
  );
  const chosen = shown.find((e) => e.template === template);
  const canRun = chosen !== undefined && target !== "" && !running;

  const start = async () => {
    if (!canRun) return;
    setRunning(true);
    setError(null);
    try {
      const upid: string = await ipc.invoke(IPC_STORAGE.aplDownload, hostId, node, target, chosen.template);
      onTask(upid, node);
      onClose();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 560, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Templates CT de {node}</h5>} done={onClose}>
            <WizardStep
              title="Templates"
              prevLabel="Annuler"
              nextLabel="Télécharger"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                void start();
                return false;
              }}
            >
              <div style={column}>
                {list === null && error === null && (
                  <div>
                    <Spinner /> Chargement des templates...
                  </div>
                )}
                {list !== null && (
                  <>
                    <Field label="Filtre">
                      <Input value={filter} onChange={setFilter} placeholder="debian, ubuntu..." />
                    </Field>
                    <div style={{ maxHeight: 260, overflow: "auto" }}>
                      {shown.length === 0 && <div style={{ color: "var(--textColorSecondary)" }}>Aucun template</div>}
                      {shown.map((e) => (
                        <label
                          key={`apl:${e.template}`}
                          style={{ display: "flex", gap: 8, padding: "2px 0", cursor: "pointer" }}
                        >
                          <input
                            type="radio"
                            name="apl-template"
                            checked={e.template === template}
                            onChange={() => setTemplate(e.template)}
                          />
                          <span>
                            {e.template}
                            {e.headline !== "" && (
                              <span style={{ color: "var(--textColorSecondary)" }}> : {e.headline}</span>
                            )}
                          </span>
                        </label>
                      ))}
                    </div>
                    <Field label="Stockage cible">
                      <Select
                        value={target}
                        options={stringOptions(storages)}
                        onChange={(o) => o && setTarget(o.value)}
                      />
                    </Field>
                  </>
                )}
                <Errors list={error === null ? [] : [error]} />
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}
