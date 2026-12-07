import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { DEFAULT_VC_PORT, IPC } from "../../common/types";
import { uiError } from "../format";
import { FormRow, UiScope } from "./ui";

import type { ReactNode } from "react";

import type { ConnectionTest, HostConfig, HostDraft } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Dialog, Input, Wizard, WizardStep } = Renderer.Component;

export interface HostFormProps {
  ipc: IpcLike;
  /** The vCenter to edit; a new one when absent. */
  host?: HostConfig;
  onClose: () => void;
  onSaved: (host: HostConfig) => void;
}

export interface Fields {
  name: string;
  address: string;
  port: string;
  username: string;
  password: string;
  tlsFingerprint: string;
  extraCa: string;
}

const column = { display: "flex", flexDirection: "column", gap: 12 } as const;
const code = { fontFamily: "var(--font-monospace)", wordBreak: "break-all" } as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <FormRow label={label}>{children}</FormRow>;
}

/** What the test result is valid for: any edit of one of these invalidates it. */
const signature = (f: Fields) =>
  JSON.stringify([f.name, f.address, f.port, f.username, f.password, f.tlsFingerprint, f.extraCa]);

export function toDraft(f: Fields, host?: HostConfig): HostDraft {
  return {
    ...(host ? { id: host.id } : {}),
    name: f.name.trim(),
    address: f.address.trim(),
    port: Number(f.port),
    username: f.username.trim(),
    ...(f.tlsFingerprint ? { tlsFingerprint: f.tlsFingerprint } : {}),
    ...(f.extraCa ? { extraCa: f.extraCa } : {}),
    // An empty password keeps the stored one: main reads it itself.
    ...(f.password ? { password: f.password } : {}),
  };
}

/** Main keeps the stored password only for the same address, port and account. */
export const needsPassword = (f: Fields, host?: HostConfig): boolean =>
  !host || f.address.trim() !== host.address || Number(f.port) !== host.port || f.username.trim() !== host.username;

/**
 * Form to add or edit a vCenter. The password field is write-only: never pre-filled, kept in the form's own state
 * only, sent to main on test and save, and dropped with the form.
 */
export function HostForm({ ipc, host, onClose, onSaved }: HostFormProps) {
  const [f, setF] = useState<Fields>(() => ({
    name: host?.name ?? "",
    address: host?.address ?? "",
    port: String(host?.port ?? DEFAULT_VC_PORT),
    username: host?.username ?? "",
    password: "",
    tlsFingerprint: host?.tlsFingerprint ?? "",
    extraCa: host?.extraCa ?? "",
  }));
  const [tested, setTested] = useState<{ sig: string; result: ConnectionTest } | null>(null);
  const [testing, setTesting] = useState(false);
  const [trusting, setTrusting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const update = (patch: Partial<Fields>) => setF((cur) => ({ ...cur, ...patch }));

  const runTest = async (fields: Fields) => {
    setTesting(true);
    setError(null);
    try {
      const result: ConnectionTest = await ipc.invoke(IPC.hostsTest, toDraft(fields, host));
      setTested({ sig: signature(fields), result });
    } catch (e) {
      setTested(null);
      setError(uiError(e));
    } finally {
      setTesting(false);
    }
  };

  const pin = () => {
    const fp = tested?.result.tls?.fingerprint;
    if (!fp) return;
    const next = { ...f, tlsFingerprint: fp };
    setF(next);
    void runTest(next);
  };

  const trustVmca = async () => {
    const fp = tested?.result.tls?.fingerprint;
    if (!fp) return;
    setTrusting(true);
    setError(null);
    try {
      // Main reads the address and port only: the password does not go with this call.
      const pem: string = await ipc.invoke(IPC.hostsTrustVmca, toDraft({ ...f, password: "" }, host), fp);
      const next = { ...f, extraCa: pem };
      setF(next);
      await runTest(next);
    } catch (e) {
      setError(uiError(e));
    } finally {
      setTrusting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved: HostConfig = await ipc.invoke(IPC.hostsSave, toDraft(f, host));
      onSaved(saved);
    } catch (e) {
      setError(uiError(e));
      setSaving(false);
    }
  };

  const fresh = tested !== null && tested.sig === signature(f);
  const result = fresh ? tested.result : undefined;
  const tls = result?.tls;
  const pinned = f.tlsFingerprint !== "";
  const port = Number(f.port);
  const portOk = f.port.trim() !== "" && Number.isInteger(port) && port >= 1 && port <= 65535;
  const passwordMissing = needsPassword(f, host) && f.password === "";
  const complete = f.address.trim() !== "" && f.username.trim() !== "" && portOk && !passwordMissing;
  const canSave = result?.ok === true && !saving;
  const busy = testing || trusting;

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 560, maxWidth: "90vw" }}>
          <Wizard
            header={<h5 style={{ margin: 0 }}>{host ? `Modifier ${host.name}` : "Ajouter un vCenter"}</h5>}
            done={onClose}
          >
            <WizardStep
              title="vCenter"
              prevLabel="Annuler"
              nextLabel="Enregistrer"
              disabledNext={!canSave}
              waiting={saving}
              next={() => {
                if (canSave) void save();
                // The form closes itself once saved: the wizard must not close it on a failure.
                return false;
              }}
              moreButtons={
                <Button label="Tester" waiting={testing} disabled={!complete || busy} onClick={() => void runTest(f)} />
              }
            >
              <div style={column}>
                <Field label="Nom">
                  <Input autoFocus value={f.name} onChange={(v) => update({ name: v })} />
                </Field>
                <Field label="Adresse">
                  <Input
                    required
                    value={f.address}
                    onChange={(v) => update({ address: v })}
                    placeholder="vcenter.example.lan"
                  />
                </Field>
                <Field label="Port">
                  <Input required type="number" value={f.port} onChange={(v) => update({ port: v })} />
                </Field>
                {!portOk && <div style={{ color: "var(--colorError)" }}>Port invalide (1 à 65535).</div>}
                <Field label="Utilisateur">
                  <Input
                    required
                    value={f.username}
                    onChange={(v) => update({ username: v })}
                    placeholder="utilisateur@domaine ou DOMAINE\utilisateur"
                  />
                </Field>
                <Field label="Mot de passe">
                  <Input
                    required={needsPassword(f, host)}
                    type="password"
                    autoComplete="new-password"
                    value={f.password}
                    onChange={(v) => update({ password: v })}
                    placeholder={host && !needsPassword(f, host) ? "inchangé" : ""}
                  />
                </Field>
                {host && passwordMissing && (
                  <div style={{ color: "var(--textColorSecondary)" }}>
                    L’adresse, le port ou l’utilisateur a changé : saisissez le mot de passe.
                  </div>
                )}
                {result?.ok && (
                  <div style={{ color: "var(--colorSuccess)" }}>
                    Connexion réussie
                    {result.version
                      ? ` (vCenter ${result.version}${result.build ? ` build ${result.build}` : ""})`
                      : ""}
                  </div>
                )}
                {result && !result.ok && result.authRefused && (
                  <div style={{ color: "var(--colorError)" }}>Échec : identifiants refusés</div>
                )}
                {result && !result.ok && !result.authRefused && result.error !== undefined && (
                  <div style={{ color: "var(--colorError)" }}>Échec : {uiError(result.error)}</div>
                )}
                {tls && !tls.trusted && (
                  <div style={column}>
                    <div>Certificat non reconnu.</div>
                    <div>Sujet : {tls.subject}</div>
                    <div>Émetteur : {tls.issuer}</div>
                    <div>Expiration : {tls.validTo}</div>
                    <div>
                      Empreinte : <span style={code}>{tls.fingerprint}</span>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      <Button
                        primary
                        label="Faire confiance à l’autorité du vCenter"
                        waiting={trusting}
                        disabled={busy}
                        onClick={() => void trustVmca()}
                      />
                      {!pinned && <Button label="Épingler ce certificat" disabled={busy} onClick={pin} />}
                    </div>
                  </div>
                )}
                {f.extraCa !== "" && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ flex: 1 }}>Autorité du vCenter approuvée pour cet hôte.</span>
                    <Button accent label="Retirer l’autorité" disabled={busy} onClick={() => update({ extraCa: "" })} />
                  </div>
                )}
                {pinned && (
                  <div style={column}>
                    <div>
                      Certificat épinglé : <span style={code}>{f.tlsFingerprint}</span>
                    </div>
                    <div>
                      <Button
                        accent
                        label="Retirer l’épinglage"
                        disabled={busy}
                        onClick={() => update({ tlsFingerprint: "" })}
                      />
                    </div>
                  </div>
                )}
                {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}
