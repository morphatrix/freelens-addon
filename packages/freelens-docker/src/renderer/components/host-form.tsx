import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC } from "../../common/types";
import { errorMessage } from "../format";
import {
  canSave,
  confirmFingerprint,
  draftComplete,
  fingerprintToSave,
  hasKey,
  initialWizard,
  needsConfirmation,
  recordTest,
  setDraft,
  setKey,
  testParams,
} from "../host-wizard";
import { wizardCommands } from "../setup-snippet";

import type { ReactNode } from "react";

import type { ConnectionTest, HostConfig } from "../../common/types";
import type { HostWizardState } from "../host-wizard";
import type { IpcLike } from "../store";

const { Button, Checkbox, CopyToClipboardIcon, Dialog, FilePicker, Input, Wizard, WizardStep } = Renderer.Component;

/** A private key file is a few KiB; anything larger is not one. */
const MAX_KEY_FILE_BYTES = 64 * 1024;

export interface HostFormProps {
  ipc: IpcLike;
  /** The host to edit; a new host when absent. */
  host?: HostConfig;
  /** Opens at the connection test, to review the fingerprint of a host whose key changed. */
  reviewFingerprint?: boolean;
  onClose: () => void;
  onSaved: (host: HostConfig) => void;
}

const field = { display: "flex", flexDirection: "column", gap: 4 } as const;
const column = { display: "flex", flexDirection: "column", gap: 12 } as const;
const errorStyle = { color: "var(--colorError)" } as const;
const code = { fontFamily: "var(--font-monospace)", wordBreak: "break-all" } as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={field}>
      <span style={{ color: "var(--textColorSecondary)" }}>{label}</span>
      {children}
    </label>
  );
}

/** Setup commands for a new host; for an edited one, commands that only replace its key. */
function SetupSnippet({ editing, username, publicKey }: { editing: boolean; username: string; publicKey: string }) {
  let text: string;
  try {
    text = wizardCommands(editing, username, publicKey);
  } catch (e) {
    return <div style={errorStyle}>Impossible de préparer les commandes : {errorMessage(e)}</div>;
  }
  return (
    <div style={column}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ flex: 1 }}>
          {editing ? "À exécuter en root sur l'hôte pour remplacer la clé :" : "À exécuter en root sur l'hôte :"}
        </span>
        <CopyToClipboardIcon getText={() => text} />
      </div>
      <pre
        style={{
          ...code,
          margin: 0,
          padding: "var(--padding)",
          whiteSpace: "pre-wrap",
          background: "var(--mainBackground)",
          border: "1px solid var(--borderFaintColor)",
        }}
      >
        {text}
      </pre>
    </div>
  );
}

function TestResult({ w, onConfirm }: { w: HostWizardState; onConfirm: (v: boolean) => void }) {
  const r: ConnectionTest | undefined = w.test?.result;
  if (!r) return null;
  return (
    <div style={column}>
      {r.error !== undefined && <div style={errorStyle}>Échec : {r.error}</div>}
      {r.fingerprint && (
        <div>
          Empreinte de l'hôte : <span style={code}>{r.fingerprint}</span>
        </div>
      )}
      {r.ok && r.fingerprint && r.knownHostsMatch && (
        <div style={{ color: "var(--colorSuccess)" }}>Présente dans known_hosts</div>
      )}
      {needsConfirmation(w) && (
        <Checkbox label="J'ai vérifié cette empreinte" value={w.confirmed} onChange={onConfirm} />
      )}
      {r.dockerVersion !== undefined && <div>Docker {r.dockerVersion}</div>}
    </div>
  );
}

/**
 * Wizard to add or edit a host: address, key (generated or imported, kept in main), setup commands,
 * connection test with host key confirmation, save. The private key never stays in the renderer.
 */
export function HostForm({ ipc, host, reviewFingerprint = false, onClose, onSaved }: HostFormProps) {
  const [w, setW] = useState(() => initialWizard(host, reviewFingerprint));
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const takeKey = async (obtain: () => Promise<{ keyId: string; publicKey: string }>) => {
    setKeyBusy(true);
    setKeyError(null);
    try {
      const key = await obtain();
      setW((cur) => setKey(cur, key.keyId));
      setPublicKey(key.publicKey);
    } catch (e) {
      setKeyError(errorMessage(e));
    } finally {
      setKeyBusy(false);
    }
  };

  const generate = () => takeKey(() => ipc.invoke(IPC.keyGenerate));

  // The PEM is read here and handed to main at once; it is kept in no state.
  const importKey = (files: File[]) => {
    const file = files[0];
    if (!file) return;
    if (file.size > MAX_KEY_FILE_BYTES) {
      setKeyError(`${file.name} : fichier trop grand pour une clé privée`);
      return;
    }
    void takeKey(async () => ipc.invoke(IPC.keyImport, await file.text()));
  };

  const test = async () => {
    const params = testParams(w);
    setTesting(true);
    setTestError(null);
    try {
      const result: ConnectionTest = await ipc.invoke(IPC.hostsTest, { ...w.draft }, params.keyId);
      setW((cur) => recordTest(cur, params, result));
    } catch (e) {
      // Validation errors of main (validateDraft) and an expired key id land here.
      setTestError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    const fingerprint = fingerprintToSave(w);
    // Enter in the step submits it even while the button is disabled.
    if (!canSave(w) || fingerprint === null || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved: HostConfig = await ipc.invoke(IPC.hostsSave, { ...w.draft }, fingerprint, w.keyId);
      onSaved(saved);
    } catch (e) {
      setSaveError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const update = (patch: Parameters<typeof setDraft>[1]) => setW((cur) => setDraft(cur, patch));
  const fingerprint = fingerprintToSave(w);

  return (
    <Dialog isOpen close={onClose} modal>
      <div style={{ width: 640, maxWidth: "90vw" }}>
        <Wizard
          header={<h5 style={{ margin: 0 }}>{host ? `Modifier ${host.name}` : "Ajouter un hôte Docker"}</h5>}
          step={w.step}
          done={onClose}
        >
          <WizardStep title="Hôte" prevLabel="Annuler" disabledNext={!draftComplete(w.draft)}>
            <div style={column}>
              <Field label="Nom">
                <Input autoFocus required value={w.draft.name} onChange={(v) => update({ name: v })} />
              </Field>
              <Field label="Adresse">
                <Input
                  required
                  value={w.draft.address}
                  onChange={(v) => update({ address: v.trim() })}
                  placeholder="10.0.0.5 ou docker.example.lan"
                />
              </Field>
              <Field label="Port SSH">
                <Input
                  required
                  type="number"
                  min={1}
                  max={65535}
                  value={String(w.draft.port)}
                  onChange={(v) => update({ port: Number(v) })}
                />
              </Field>
              <Field label="Utilisateur">
                <Input required value={w.draft.username} onChange={(v) => update({ username: v.trim() })} />
              </Field>
              {w.editing && <small>Changer l'adresse, le port ou l'utilisateur impose un nouveau test.</small>}
            </div>
          </WizardStep>
          <WizardStep title="Clé" disabledNext={!hasKey(w) || keyBusy}>
            <div style={column}>
              {w.editing && w.keyId === undefined && <div>La clé actuelle de l'hôte est conservée.</div>}
              <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                <Button primary label="Générer une clé ed25519" waiting={keyBusy} onClick={generate} />
                <FilePicker label="Importer une clé privée" maxSize={MAX_KEY_FILE_BYTES} handler={importKey} />
              </div>
              <small>
                Clé dédiée, sans passphrase. La clé privée reste dans le processus principal de Freelens, qui la range
                dans son stockage sécurisé à l'enregistrement.
              </small>
              {keyError !== null && <div style={errorStyle}>{keyError}</div>}
              {publicKey !== null && (
                <SetupSnippet editing={w.editing} username={w.draft.username} publicKey={publicKey} />
              )}
            </div>
          </WizardStep>
          <WizardStep title="Connexion" disabledNext={!canSave(w)}>
            <div style={column}>
              {reviewFingerprint && host && (
                <div>
                  Empreinte enregistrée : <span style={code}>{host.hostKeyFingerprint}</span>
                </div>
              )}
              <div>
                <Button primary label="Tester la connexion" waiting={testing} disabled={!hasKey(w)} onClick={test} />
              </div>
              {testError !== null && <div style={errorStyle}>{testError}</div>}
              <TestResult w={w} onConfirm={(v) => setW((cur) => confirmFingerprint(cur, v))} />
            </div>
          </WizardStep>
          <WizardStep
            title="Enregistrer"
            nextLabel="Enregistrer"
            disabledNext={!canSave(w)}
            waiting={saving}
            next={() => {
              void save();
            }}
          >
            <div style={column}>
              <div>
                {w.draft.name} : {w.draft.username}@{w.draft.address}:{w.draft.port}
              </div>
              {fingerprint !== null ? (
                <div>
                  Empreinte épinglée : <span style={code}>{fingerprint}</span>
                </div>
              ) : (
                <div style={errorStyle}>Testez la connexion et confirmez l'empreinte avant d'enregistrer.</div>
              )}
              {saveError !== null && <div style={errorStyle}>{saveError}</div>}
            </div>
          </WizardStep>
        </Wizard>
      </div>
    </Dialog>
  );
}
