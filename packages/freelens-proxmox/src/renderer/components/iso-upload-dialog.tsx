import { Renderer } from "@freelensapp/extensions";
import { useEffect, useRef, useState } from "react";
import { IPC_STORAGE } from "../../common/ipc-storage";
import { formatBytes, uiError } from "../format";
import { column, Errors } from "./guest-fields";
import { UiScope } from "./ui";

import type { IsoPick, UploadProgress } from "../../common/ipc-storage";
import type { IpcLike } from "../store";

const { Button, Dialog, Wizard, WizardStep } = Renderer.Component;

export interface IsoUploadDialogProps {
  ipc: IpcLike;
  hostId: string;
  node: string;
  storage: string;
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

const newUploadId = () => `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function IsoUploadDialog({ ipc, hostId, node, storage, onClose, onTask }: IsoUploadDialogProps) {
  const [pick, setPick] = useState<IsoPick | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const uploadId = useRef<string | null>(null);

  const ipcRef = useRef(ipc);
  ipcRef.current = ipc;

  useEffect(() => {
    const off = ipc.listen(IPC_STORAGE.evUploadProgress, (_e, p: UploadProgress) => {
      if (p.uploadId === uploadId.current) setProgress(p);
    });
    return off;
  }, [ipc]);

  // Only the unmount cancels a running upload; a new ipc identity must not.
  useEffect(
    () => () => {
      if (uploadId.current !== null) {
        void ipcRef.current.invoke(IPC_STORAGE.uploadCancel, uploadId.current).catch(() => undefined);
      }
    },
    [],
  );

  const choose = async () => {
    setError(null);
    try {
      const p: IsoPick | null = await ipc.invoke(IPC_STORAGE.isoPick);
      if (p !== null) setPick(p);
    } catch (e) {
      setError(uiError(e));
    }
  };

  const start = async () => {
    if (pick === null || running) return;
    const id = newUploadId();
    uploadId.current = id;
    setProgress(null);
    setRunning(true);
    setError(null);
    try {
      const upid: string = await ipc.invoke(IPC_STORAGE.isoUpload, hostId, node, storage, pick.token, id);
      uploadId.current = null;
      onTask(upid, node);
      onClose();
    } catch (e) {
      uploadId.current = null;
      setError(uiError(e));
      // The token is burned by the attempt: a new file must be chosen.
      setPick(null);
      setRunning(false);
    }
  };

  const cancel = () => {
    if (uploadId.current !== null) void ipc.invoke(IPC_STORAGE.uploadCancel, uploadId.current).catch(() => undefined);
  };

  const pct = progress !== null && progress.size > 0 ? Math.round((progress.sent / progress.size) * 100) : 0;
  return (
    <Dialog isOpen close={running ? cancel : onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Téléverser une ISO vers {storage}</h5>} done={onClose}>
            <WizardStep
              title="ISO"
              prevLabel={running ? "Interrompre" : "Annuler"}
              nextLabel="Téléverser"
              disabledNext={pick === null || running}
              waiting={running}
              prev={() => {
                if (running) {
                  cancel();
                  return;
                }
                onClose();
              }}
              next={() => {
                void start();
                return false;
              }}
            >
              <div style={column}>
                <div>
                  <Button label="Choisir un fichier" disabled={running} onClick={() => void choose()} />
                </div>
                {pick !== null && (
                  <div>
                    {pick.name} ({formatBytes(pick.size)})
                  </div>
                )}
                {running && (
                  <div>
                    <progress value={pct} max={100} style={{ width: "100%" }} />
                    <div style={{ color: "var(--textColorSecondary)" }}>
                      {formatBytes(progress?.sent ?? 0)} / {formatBytes(progress?.size ?? pick?.size)} ({pct} %)
                    </div>
                  </div>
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
