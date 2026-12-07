import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC_STORAGE } from "../../common/ipc-storage";
import { formatBytes, uiError } from "../format";
import { pickDownloadKind } from "../storage-view";
import { column, Errors, Field } from "./guest-fields";
import { UiScope } from "./ui";

import type { DownloadUrlRequest, UrlMetadata } from "../../common/ipc-storage";
import type { IpcLike } from "../store";

const { Button, Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

export interface UrlDownloadDialogProps {
  ipc: IpcLike;
  hostId: string;
  node: string;
  storage: string;
  /** Content kinds of the storage; the dialog offers the iso and vztmpl ones. */
  contents: string[];
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

const ALGORITHMS = ["sha256", "sha512", "sha1", "md5", "sha224", "sha384"].map((v) => ({ value: v, label: v }));
const KIND_LABEL: Record<string, string> = { iso: "ISO", vztmpl: "Template CT" };

export function UrlDownloadDialog({ ipc, hostId, node, storage, contents, onClose, onTask }: UrlDownloadDialogProps) {
  const kinds = contents.filter((c): c is "iso" | "vztmpl" => c === "iso" || c === "vztmpl");
  const [url, setUrl] = useState("");
  const [filename, setFilename] = useState("");
  const [kind, setKind] = useState<"iso" | "vztmpl">(kinds[0] ?? "iso");
  const [verify, setVerify] = useState(true);
  const [algorithm, setAlgorithm] = useState("sha256");
  const [checksum, setChecksum] = useState("");
  const [meta, setMeta] = useState<UrlMetadata | null>(null);
  const [checking, setChecking] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = async () => {
    setChecking(true);
    setError(null);
    try {
      const m: UrlMetadata = await ipc.invoke(IPC_STORAGE.urlMetadata, hostId, node, url.trim(), verify);
      setMeta(m);
      if (m.filename !== undefined && filename === "") setFilename(m.filename);
      const k = pickDownloadKind(m.filename ?? filename, m.mimetype, kinds);
      if (k !== undefined) setKind(k);
    } catch (e) {
      setMeta(null);
      setError(uiError(e));
    } finally {
      setChecking(false);
    }
  };

  const sum = checksum.trim();
  const sumOk = sum === "" || /^[0-9a-fA-F]{32,128}$/.test(sum);
  const canRun = url.trim() !== "" && filename.trim() !== "" && sumOk && kinds.length > 0 && !running;

  const start = async () => {
    if (!canRun) return;
    setRunning(true);
    setError(null);
    const req: DownloadUrlRequest = {
      url: url.trim(),
      filename: filename.trim(),
      content: kind,
      verifyCertificates: verify,
      ...(sum !== "" ? { checksum: sum, algorithm } : {}),
    };
    try {
      const upid: string = await ipc.invoke(IPC_STORAGE.downloadUrl, hostId, node, storage, req);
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
        <div style={{ width: 520, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Télécharger vers {storage}</h5>} done={onClose}>
            <WizardStep
              title="URL"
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
                <Field label="URL">
                  <Input value={url} onChange={setUrl} placeholder="https://" />
                </Field>
                <Checkbox label="Vérifier les certificats" value={verify} onChange={setVerify} />
                <div>
                  <Button
                    label="Interroger l’URL"
                    disabled={url.trim() === "" || checking}
                    waiting={checking}
                    onClick={() => void check()}
                  />
                </div>
                {meta !== null && (
                  <div style={{ color: "var(--textColorSecondary)" }}>
                    {meta.size !== undefined ? `Taille : ${formatBytes(meta.size)}` : "Taille inconnue"}
                    {meta.mimetype !== undefined ? ` (${meta.mimetype})` : ""}
                  </div>
                )}
                {kinds.length > 1 && (
                  <Field label="Type de contenu">
                    <Select
                      value={kind}
                      options={kinds.map((k) => ({ value: k, label: KIND_LABEL[k] ?? k }))}
                      onChange={(o) => o && setKind(o.value)}
                    />
                  </Field>
                )}
                <Field label="Nom du fichier">
                  <Input value={filename} onChange={setFilename} />
                </Field>
                <Field label="Somme de contrôle (facultatif)">
                  <Input value={checksum} onChange={setChecksum} placeholder="Hexadécimal" />
                </Field>
                {sum !== "" && (
                  <Field label="Algorithme">
                    <Select value={algorithm} options={ALGORITHMS} onChange={(o) => o && setAlgorithm(o.value)} />
                  </Field>
                )}
                <Errors
                  list={[
                    ...(sumOk ? [] : ["Somme de contrôle invalide : hexadécimal, 32 à 128 caractères."]),
                    ...(error === null ? [] : [error]),
                  ]}
                />
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}
