import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { agentCompose } from "../../common/agent-compose";
import { DEFAULT_DOCKER_COMMAND, IPC, isDockerCommandAllowed, SUDO_DOCKER_COMMAND } from "../../common/types";
import { errorMessage } from "../format";
import {
  canSave,
  confirmedForTest,
  confirmFingerprint,
  draftComplete,
  fingerprintToSave,
  hasCredential,
  initialWizard,
  isConfirmed,
  needsConfirmation,
  recordTest,
  setDraft,
  setKey,
  setMethod,
  setPassword,
  testParams,
  wizardMethod,
} from "../host-wizard";
import { wizardCommands } from "../setup-snippet";

import type { ReactNode } from "react";

import type { AuthMethod, ConnectionTest, HostConfig } from "../../common/types";
import type { HostWizardState } from "../host-wizard";
import type { IpcLike } from "../store";

const { Button, Checkbox, CopyToClipboardIcon, Dialog, FilePicker, Input, Radio, RadioGroup, Wizard, WizardStep } =
  Renderer.Component;

/** The docker command radio: one of the two presets, or the free field. */
type CommandChoice = typeof DEFAULT_DOCKER_COMMAND | typeof SUDO_DOCKER_COMMAND | "custom";
const PRESET_COMMANDS: string[] = [DEFAULT_DOCKER_COMMAND, SUDO_DOCKER_COMMAND];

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
          {editing
            ? "À exécuter en root sur l'hôte (Debian, Ubuntu ou équivalent) pour remplacer la clé :"
            : "À exécuter en root sur l'hôte (Debian, Ubuntu ou équivalent) :"}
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

/** The compose file to paste on the host, for the generated key; the error text when it cannot be built. */
function AgentCompose({ port, publicKey }: { port: number; publicKey: string }) {
  let text: string;
  try {
    text = agentCompose({ port, publicKey });
  } catch (e) {
    return <div style={errorStyle}>Impossible de préparer le fichier compose : {errorMessage(e)}</div>;
  }
  return (
    <div style={column}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ flex: 1 }}>
          Collez ce fichier dans Container Manager (Projet), Portainer (Stack) ou lancez docker compose up -d --build,
          puis testez.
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
      {r.fingerprint && r.knownHostsMatch && (
        <div style={{ color: "var(--colorSuccess)" }}>Présente dans known_hosts</div>
      )}
      {r.authPending && (
        <div>
          Mot de passe non envoyé : vérifiez l'empreinte, cochez la case, le test reprend alors avec le mot de passe,
          vers cette clé seulement.
        </div>
      )}
      {needsConfirmation(w) && (
        <Checkbox label="J'ai vérifié cette empreinte" value={isConfirmed(w)} onChange={onConfirm} />
      )}
      {r.dockerVersion !== undefined && <div>Docker {r.dockerVersion}</div>}
    </div>
  );
}

/**
 * Wizard to add or edit a host: address and docker command, authentication (key generated or
 * imported and kept in main, or password), setup commands, connection test with host key
 * confirmation, save. The private key never stays in the renderer; a typed password stays in the
 * wizard state only until it saves or closes.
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
  const [customCommand, setCustomCommand] = useState(() => !PRESET_COMMANDS.includes(w.draft.dockerCommand));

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

  /** Runs a test of `cur`; a password test carries the confirmed fingerprint, the only key it may go to. */
  const runTest = async (cur: HostWizardState) => {
    const params = testParams(cur);
    setTesting(true);
    setTestError(null);
    try {
      const result: ConnectionTest = await ipc.invoke(
        IPC.hostsTest,
        { ...cur.draft },
        params.keyId,
        params.password,
        confirmedForTest(cur),
      );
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
    const { keyId, password } = testParams(w);
    setSaving(true);
    setSaveError(null);
    try {
      const saved: HostConfig = await ipc.invoke(IPC.hostsSave, { ...w.draft }, fingerprint, keyId, password);
      setW((cur) => setPassword(cur, ""));
      onSaved(saved);
    } catch (e) {
      setSaveError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const update = (patch: Parameters<typeof setDraft>[1]) => setW((cur) => setDraft(cur, patch));
  const fingerprint = fingerprintToSave(w);
  const close = () => {
    setW((cur) => setPassword(cur, ""));
    onClose();
  };
  const commandChoice: CommandChoice = customCommand ? "custom" : (w.draft.dockerCommand as CommandChoice);
  const chooseCommand = (choice: CommandChoice) => {
    setCustomCommand(choice === "custom");
    if (choice !== "custom") update({ dockerCommand: choice });
  };
  const passwordAuth = w.draft.auth === "password";
  const method = wizardMethod(w);
  const legacy = method === "key";
  const methodLabel = { agent: "Agent", direct: "Connexion directe", key: "Clé dédiée (existant)" }[method];

  return (
    <Dialog isOpen close={close} modal>
      <div style={{ width: 640, maxWidth: "90vw" }}>
        <Wizard
          header={<h5 style={{ margin: 0 }}>{host ? `Modifier ${host.name}` : "Ajouter un hôte Docker"}</h5>}
          step={w.step}
          done={close}
        >
          <WizardStep title="Méthode" prevLabel="Annuler">
            <div style={column}>
              {w.editing ? (
                <div>Méthode : {methodLabel}. Elle ne se change pas sur un hôte existant.</div>
              ) : (
                <RadioGroup<"agent" | "direct">
                  value={method === "direct" ? "direct" : "agent"}
                  onChange={(m) => setW((cur) => setMethod(cur, m))}
                >
                  <Radio label="Agent (conteneur sur l'hôte, recommandé)" value="agent" />
                  <Radio label="Connexion directe (utilisateur du groupe docker, mot de passe)" value="direct" />
                </RadioGroup>
              )}
            </div>
          </WizardStep>
          <WizardStep title="Hôte" disabledNext={!draftComplete(w.draft)}>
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
              <Field label={method === "agent" ? "Port de l'agent" : "Port SSH"}>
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
                <Input
                  required
                  disabled={method === "agent"}
                  value={w.draft.username}
                  onChange={(v) => update({ username: v.trim() })}
                />
              </Field>
              {method === "direct" && <small>Le compte doit être membre du groupe docker sur l'hôte.</small>}
              {/* A div, not Field: a label around the radios would nest their own labels. */}
              {legacy && (
                <div style={field}>
                  <span style={{ color: "var(--textColorSecondary)" }}>Commande Docker</span>
                  <RadioGroup<CommandChoice> value={commandChoice} onChange={chooseCommand}>
                    <Radio label={DEFAULT_DOCKER_COMMAND} value={DEFAULT_DOCKER_COMMAND} />
                    <Radio
                      label={`${SUDO_DOCKER_COMMAND} (socket Docker réservé à root, Synology)`}
                      value={SUDO_DOCKER_COMMAND}
                    />
                    <Radio label="Autre" value="custom" />
                  </RadioGroup>
                </div>
              )}
              {legacy && customCommand && (
                <Field label="Commande personnalisée">
                  <Input
                    value={w.draft.dockerCommand}
                    onChange={(v) => update({ dockerCommand: v })}
                    placeholder="sudo -n /usr/local/bin/docker system dial-stdio"
                  />
                  {!isDockerCommandAllowed(w.draft.dockerCommand) && (
                    <small style={errorStyle}>
                      Seule « [sudo -n ][/chemin/absolu/]docker system dial-stdio » est acceptée.
                    </small>
                  )}
                </Field>
              )}
              {w.editing && (
                <small>
                  {legacy
                    ? "Changer l'adresse, le port, l'utilisateur, la commande Docker ou l'authentification impose un nouveau test."
                    : "Changer l'adresse, le port, l'utilisateur ou l'authentification impose un nouveau test."}
                </small>
              )}
            </div>
          </WizardStep>
          <WizardStep
            title={method === "agent" ? "Agent" : "Authentification"}
            disabledNext={!hasCredential(w) || keyBusy}
          >
            <div style={column}>
              {legacy && (
                <RadioGroup<AuthMethod> value={w.draft.auth} onChange={(auth) => update({ auth })}>
                  <Radio label="Clé dédiée (recommandé)" value="key" />
                  <Radio label="Mot de passe" value="password" />
                </RadioGroup>
              )}
              {method === "agent" ? (
                <>
                  {w.storedAuth === "key" && w.keyId === undefined && (
                    <div>La clé actuelle de l'hôte est conservée.</div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                    <Button primary label="Générer une clé ed25519" waiting={keyBusy} onClick={generate} />
                  </div>
                  <small>
                    La clé privée reste dans le processus principal de Freelens, qui la range dans son stockage sécurisé
                    à l'enregistrement. Seule la clé publique figure dans le compose.
                  </small>
                  {keyError !== null && <div style={errorStyle}>{keyError}</div>}
                  {publicKey !== null ? (
                    <AgentCompose port={w.draft.port} publicKey={publicKey} />
                  ) : (
                    <small>Générez une clé pour obtenir le fichier compose de l'agent.</small>
                  )}
                </>
              ) : passwordAuth ? (
                <>
                  <Field label="Mot de passe">
                    <Input
                      type="password"
                      autoComplete="off"
                      value={w.password}
                      onChange={(v) => setW((cur) => setPassword(cur, v))}
                      placeholder={w.storedAuth === "password" ? "Laisser vide pour conserver l'actuel" : undefined}
                    />
                  </Field>
                  <div style={{ color: "var(--colorWarning)" }}>
                    {legacy
                      ? "Le mot de passe donne un accès shell complet au compte : préférez une clé dédiée limitée à Docker. "
                      : "Le mot de passe donne un accès shell complet au compte : préférez l'agent. "}
                    Le mot de passe est rangé dans le trousseau macOS.
                  </div>
                </>
              ) : (
                <>
                  {w.storedAuth === "key" && w.keyId === undefined && (
                    <div>La clé actuelle de l'hôte est conservée.</div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                    <Button primary label="Générer une clé ed25519" waiting={keyBusy} onClick={generate} />
                    <FilePicker label="Importer une clé privée" maxSize={MAX_KEY_FILE_BYTES} handler={importKey} />
                  </div>
                  <small>
                    Clé dédiée, sans passphrase. La clé privée reste dans le processus principal de Freelens, qui la
                    range dans son stockage sécurisé à l'enregistrement.
                  </small>
                  {keyError !== null && <div style={errorStyle}>{keyError}</div>}
                  {publicKey !== null &&
                    (w.draft.dockerCommand === DEFAULT_DOCKER_COMMAND ? (
                      <SetupSnippet editing={w.editing} username={w.draft.username} publicKey={publicKey} />
                    ) : (
                      <small>
                        Préparation de l'hôte pour « {w.draft.dockerCommand} » : voir le README (recette Synology DSM).
                      </small>
                    ))}
                </>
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
                <Button
                  primary
                  label="Tester la connexion"
                  waiting={testing}
                  disabled={!hasCredential(w)}
                  onClick={() => {
                    void runTest(w);
                  }}
                />
              </div>
              {testError !== null && <div style={errorStyle}>{testError}</div>}
              <TestResult
                w={w}
                onConfirm={(v) => {
                  const next = confirmFingerprint(w, v);
                  setW(next);
                  // A test stopped at the host key resumes with the password, toward the confirmed key.
                  if (v && w.test?.result.authPending && !testing) void runTest(next);
                }}
              />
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
              <div>
                {methodLabel}, {passwordAuth ? "mot de passe" : "clé"}, commande{" "}
                <span style={code}>{w.draft.dockerCommand}</span>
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
