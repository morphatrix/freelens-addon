import { useState } from "react";

import type { VmCloneRequest, VmMigrateRequest, VsObject } from "../../common/types";

export const MAX_VM_NAME = 80;
export const MAX_NOTES = 4096;

const fieldStyle = { display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 } as const;

/** Same rules as main: required once trimmed, 80 characters at most, no control character. */
export function validVmName(name: string): boolean {
  const n = name.trim();
  return n.length > 0 && n.length <= MAX_VM_NAME && !/[\u0000-\u001f\u007f-\u009f]/.test(n);
}

/** Notes are free text: 4096 characters at most, no control character except tab, line feed and carriage return. */
export function validNotes(notes: string): boolean {
  return notes.length <= MAX_NOTES && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(notes);
}

export function RenameVmForm({
  name: initial,
  busy,
  onSubmit,
  onCancel,
}: {
  name: string;
  busy: boolean;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const ok = validVmName(name) && name.trim() !== initial;
  return (
    <form
      aria-label="Renommer la VM"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit(name.trim());
      }}
    >
      <label style={fieldStyle}>
        Nom
        <input value={name} maxLength={MAX_VM_NAME} onChange={(e) => setName(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          Renommer
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

export function NotesForm({
  notes: initial,
  busy,
  onSubmit,
  onCancel,
}: {
  notes: string;
  busy: boolean;
  onSubmit: (notes: string) => void;
  onCancel: () => void;
}) {
  const [notes, setNotes] = useState(initial);
  const ok = validNotes(notes) && notes !== initial;
  return (
    <form
      aria-label="Modifier les notes"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit(notes);
      }}
    >
      <label style={fieldStyle}>
        Notes
        <textarea rows={6} value={notes} maxLength={MAX_NOTES} onChange={(e) => setNotes(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          Enregistrer
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

/** Deleting a VM asks for its exact name. */
export function DeleteVmForm({
  name,
  busy,
  onSubmit,
  onCancel,
}: {
  name: string;
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  const ok = typed === name;
  return (
    <form
      aria-label="Supprimer la VM"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit();
      }}
    >
      <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>
        Supprimer la VM « {name} » et ses disques est définitif. Saisir son nom pour confirmer.
      </div>
      <label style={fieldStyle}>
        Nom de la VM
        <input value={typed} onChange={(e) => setTyped(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          Supprimer
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

const sameLabel = "(inchangé)";

function Choice({
  label,
  value,
  onChange,
  options,
  keep,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: VsObject[];
  keep: string;
}) {
  return (
    <label style={fieldStyle}>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{keep}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Clone of a VM or a template: name, optional target host and datastore from the datacenter inventory. */
export function CloneVmForm({
  vmName,
  template,
  hosts,
  datastores,
  busy,
  onSubmit,
  onCancel,
}: {
  vmName: string;
  template: boolean;
  hosts: VsObject[];
  datastores: VsObject[];
  busy: boolean;
  onSubmit: (req: VmCloneRequest) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(`${vmName}-clone`.slice(0, MAX_VM_NAME));
  const [host, setHost] = useState("");
  const [ds, setDs] = useState("");
  const [powerOn, setPowerOn] = useState(false);
  const [asTemplate, setAsTemplate] = useState(false);
  const ok = validVmName(name);
  return (
    <form
      aria-label={template ? "Déployer le modèle" : "Cloner la VM"}
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok || busy) return;
        onSubmit({
          name: name.trim(),
          ...(host !== "" && { hostRef: host }),
          ...(ds !== "" && { datastoreRef: ds }),
          powerOn: powerOn && !asTemplate,
          asTemplate,
        });
      }}
    >
      <label style={fieldStyle}>
        Nom du clone
        <input value={name} maxLength={MAX_VM_NAME} onChange={(e) => setName(e.target.value)} />
      </label>
      <Choice
        label="Hôte"
        value={host}
        onChange={setHost}
        options={hosts}
        keep={template ? "(hôte du modèle)" : "(hôte de la VM)"}
      />
      <Choice label="Datastore" value={ds} onChange={setDs} options={datastores} keep="(datastore de la source)" />
      <label style={{ display: "block", marginBottom: 8 }}>
        <input
          type="checkbox"
          checked={powerOn && !asTemplate}
          disabled={asTemplate}
          onChange={(e) => setPowerOn(e.target.checked)}
        />{" "}
        allumer après le clonage
      </label>
      {!template && (
        <label style={{ display: "block", marginBottom: 8 }}>
          <input type="checkbox" checked={asTemplate} onChange={(e) => setAsTemplate(e.target.checked)} /> créer un
          modèle
        </label>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          {template ? "Déployer" : "Cloner"}
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

/** Migration of a VM: target host and/or datastore, at least one different from the current placement. */
export function MigrateVmForm({
  currentHost,
  hosts,
  datastores,
  busy,
  onSubmit,
  onCancel,
}: {
  currentHost: string | undefined;
  hosts: VsObject[];
  datastores: VsObject[];
  busy: boolean;
  onSubmit: (req: VmMigrateRequest) => void;
  onCancel: () => void;
}) {
  const [host, setHost] = useState("");
  const [ds, setDs] = useState("");
  const ok = (host !== "" && host !== currentHost) || ds !== "";
  return (
    <form
      aria-label="Migrer la VM"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok || busy) return;
        onSubmit({
          ...(host !== "" && host !== currentHost && { hostRef: host }),
          ...(ds !== "" && { datastoreRef: ds }),
        });
      }}
    >
      <Choice label="Hôte cible" value={host} onChange={setHost} options={hosts} keep={sameLabel} />
      <Choice label="Datastore cible" value={ds} onChange={setDs} options={datastores} keep={sameLabel} />
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          Migrer
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}
