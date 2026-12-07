import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { DEFAULT_PVE_PORT, IPC } from "../../common/types";
import { uiError } from "../format";
import { FormRow, UiScope } from "./ui";

import type { ReactNode } from "react";

import type { ConnectionTest, HostConfig, HostDraft } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Checkbox, Dialog, Input, Wizard, WizardStep } = Renderer.Component;

export interface HostFormProps {
  ipc: IpcLike;
  /** The host to edit; a new host when absent. */
  host?: HostConfig;
  onClose: () => void;
  onSaved: (host: HostConfig) => void;
}

interface Fields {
  name: string;
  address: string;
  port: string;
  tokenId: string;
  tokenSecret: string;
  tlsFingerprint: string;
}

const column = { display: "flex", flexDirection: "column", gap: 12 } as const;
const code = { fontFamily: "var(--font-monospace)", wordBreak: "break-all" } as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <FormRow label={label}>{children}</FormRow>;
}

/** What the test result is valid for: any edit of one of these invalidates it. */
const signature = (f: Fields) =>
  JSON.stringify([f.name, f.address, f.port, f.tokenId, f.tokenSecret, f.tlsFingerprint]);

function toDraft(f: Fields, host?: HostConfig): HostDraft {
  return {
    ...(host ? { id: host.id } : {}),
    name: f.name.trim(),
    address: f.address.trim(),
    port: Number(f.port),
    tokenId: f.tokenId.trim(),
    ...(f.tlsFingerprint ? { tlsFingerprint: f.tlsFingerprint } : {}),
    // An empty secret keeps the stored one: main reads it itself.
    ...(f.tokenSecret ? { tokenSecret: f.tokenSecret } : {}),
  };
}

/**
 * Form to add or edit a host. The secret field is write-only: never pre-filled, sent to main
 * on test and save, and dropped with the form.
 */
export function HostForm({ ipc, host, onClose, onSaved }: HostFormProps) {
  const [f, setF] = useState<Fields>(() => ({
    name: host?.name ?? "",
    address: host?.address ?? "",
    port: String(host?.port ?? DEFAULT_PVE_PORT),
    tokenId: host?.tokenId ?? "",
    tokenSecret: "",
    tlsFingerprint: host?.tlsFingerprint ?? "",
  }));
  const [tested, setTested] = useState<{ sig: string; result: ConnectionTest } | null>(null);
  const [testing, setTesting] = useState(false);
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

  const pin = (on: boolean) => {
    const fp = tested?.result.tls?.fingerprint;
    if (!fp) return;
    const next = { ...f, tlsFingerprint: on ? fp : "" };
    setF(next);
    if (on) void runTest(next);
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
  const complete = f.address.trim() !== "" && f.tokenId.trim() !== "" && portOk && (host || f.tokenSecret !== "");
  const canSave = result?.ok === true && !saving;

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 560, maxWidth: "90vw" }}>
          <Wizard
            header={<h5 style={{ margin: 0 }}>{host ? `Modifier ${host.name}` : "Ajouter un hôte Proxmox"}</h5>}
            done={onClose}
          >
            <WizardStep
              title="Hôte Proxmox"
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
                <Button
                  label="Tester"
                  waiting={testing}
                  disabled={!complete || testing}
                  onClick={() => void runTest(f)}
                />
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
                    placeholder="pve.example.lan"
                  />
                </Field>
                <Field label="Port">
                  <Input required type="number" value={f.port} onChange={(v) => update({ port: v })} />
                </Field>
                {!portOk && <div style={{ color: "var(--colorError)" }}>Port invalide (1 à 65535).</div>}
                <Field label="Identifiant de jeton">
                  <Input
                    required
                    value={f.tokenId}
                    onChange={(v) => update({ tokenId: v })}
                    placeholder="utilisateur@pve!nom"
                  />
                </Field>
                <Field label="Secret du jeton">
                  <Input
                    required={!host}
                    type="password"
                    autoComplete="new-password"
                    value={f.tokenSecret}
                    onChange={(v) => update({ tokenSecret: v })}
                    placeholder={host ? "inchangé" : ""}
                  />
                </Field>
                {result?.ok && (
                  <div style={{ color: "var(--colorSuccess)" }}>
                    Connexion réussie{result.version ? ` (Proxmox VE ${result.version})` : ""}
                  </div>
                )}
                {result && !result.ok && result.error !== undefined && (
                  <div style={{ color: "var(--colorError)" }}>Échec : {result.error}</div>
                )}
                {tls && (!tls.trusted || pinned) && (
                  <div style={column}>
                    {!tls.trusted && <div>Certificat non reconnu par le système.</div>}
                    <div>Sujet : {tls.subject}</div>
                    <div>Émetteur : {tls.issuer}</div>
                    <div>Expiration : {tls.validTo}</div>
                    <div>
                      Empreinte : <span style={code}>{tls.fingerprint}</span>
                    </div>
                    {!pinned && <Checkbox label="Épingler ce certificat" value={false} onChange={pin} />}
                  </div>
                )}
                {pinned && (
                  <div style={column}>
                    <div>
                      Certificat épinglé : <span style={code}>{f.tlsFingerprint}</span>
                    </div>
                    <div>
                      <Button accent label="Retirer l'épinglage" onClick={() => update({ tlsFingerprint: "" })} />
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
