import { useState } from "react";

const MAX_NAME = 80;
const MAX_DESCRIPTION = 512;

const fieldStyle = { display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 } as const;

export interface CreateValues {
  name: string;
  description: string;
  memory: boolean;
  quiesce: boolean;
}

/** The name is required once trimmed, at most 80 characters. */
export function validName(name: string): boolean {
  const n = name.trim();
  return n.length > 0 && n.length <= MAX_NAME;
}

/** Form to take a snapshot: memory only for a powered-on VM, quiesce only with running Tools and no memory. */
export function CreateSnapshotForm({
  poweredOn,
  toolsRunning,
  busy,
  onSubmit,
  onCancel,
}: {
  poweredOn: boolean;
  toolsRunning: boolean;
  busy: boolean;
  onSubmit: (v: CreateValues) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [memory, setMemory] = useState(false);
  const [quiesce, setQuiesce] = useState(false);
  const ok = validName(name);

  return (
    <form
      aria-label="Créer un snapshot"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok || busy) return;
        onSubmit({
          name: name.trim(),
          description,
          memory: poweredOn && memory,
          quiesce: toolsRunning && !memory && quiesce,
        });
      }}
    >
      <label style={fieldStyle}>
        Nom
        <input value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} />
      </label>
      <label style={fieldStyle}>
        Description
        <textarea value={description} maxLength={MAX_DESCRIPTION} onChange={(e) => setDescription(e.target.value)} />
      </label>
      {poweredOn && (
        <label style={{ display: "block" }}>
          <input
            type="checkbox"
            checked={memory}
            onChange={(e) => {
              setMemory(e.target.checked);
              if (e.target.checked) setQuiesce(false);
            }}
          />{" "}
          Inclure la mémoire
        </label>
      )}
      {toolsRunning && (
        <label style={{ display: "block" }}>
          <input
            type="checkbox"
            checked={quiesce && !memory}
            disabled={memory}
            onChange={(e) => setQuiesce(e.target.checked)}
          />{" "}
          Mettre au repos l’invité (quiesce)
        </label>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button type="submit" disabled={!ok || busy}>
          Créer
        </button>
        <button type="button" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </form>
  );
}

/** Form to rename a snapshot and edit its description. */
export function RenameSnapshotForm({
  name: initialName,
  description: initialDescription,
  busy,
  onSubmit,
  onCancel,
}: {
  name: string;
  description: string;
  busy: boolean;
  onSubmit: (name: string, description: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const ok = validName(name);

  return (
    <form
      aria-label="Renommer le snapshot"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !busy) onSubmit(name.trim(), description);
      }}
    >
      <label style={fieldStyle}>
        Nom
        <input value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} />
      </label>
      <label style={fieldStyle}>
        Description
        <textarea value={description} maxLength={MAX_DESCRIPTION} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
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
