import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { isFwName } from "../../../common/admin/firewall";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import { cell, Field, FormShell, LoadView } from "./access-shared";
import { FirewallPanel, RulesView } from "./firewall-section";
import { confirmDeleteIn, FwProvider, useFwLoad } from "./fw-access";

import type { FwGroup, FwOptions, FwScope } from "../../../common/admin/firewall";
import type { AdminTabProps } from "./admin-page";

const { Button, Input, Select } = Renderer.Component;

const DATACENTER = "";

function GroupForm({ p, onClose, onSaved }: { p: AdminTabProps; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState("");
  const [comment, setComment] = useState("");
  return (
    <FormShell
      title="Nouveau groupe de sécurité"
      problem={isFwName(name) ? null : "Nom invalide."}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(IPC_ADMIN.fwGroupSave, p.hostId, name, comment === "" ? undefined : comment);
        onSaved();
      }}
    >
      <Field label="Nom">
        <Input value={name} onChange={setName} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
    </FormShell>
  );
}

/** Security groups of the datacenter, with the rules of the selected one. */
function GroupsView({ p }: { p: AdminTabProps }) {
  const { load, reload } = useFwLoad<{ groups: FwGroup[]; digest?: string; active: boolean }>(async () => {
    const [groups, o] = await Promise.all([
      p.ipc.invoke(IPC_ADMIN.fwGroups, p.hostId),
      p.ipc.invoke(IPC_ADMIN.fwOptions, p.hostId, { kind: "cluster" }),
    ]);
    const digest = (o as { options: FwOptions; digest?: string }).digest;
    const active = (o as { options: FwOptions }).options.enable === true;
    return { groups, active, ...(digest !== undefined ? { digest } : {}) };
  }, [p.hostId]);
  const [form, setForm] = useState<number | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div>
      <h5 style={{ margin: "16px 0 8px" }}>Groupes de sécurité</h5>
      <LoadView load={load}>
        {({ groups, digest, active }) => (
          <>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <tbody>
                {groups.map((g) => {
                  return (
                    <tr key={`fw-group:${g.group}`}>
                      <td style={cell}>{g.group}</td>
                      <td style={cell}>{g.comment ?? "-"}</td>
                      <td style={{ ...cell, whiteSpace: "nowrap" }}>
                        <Button
                          outlined
                          label={open === g.group ? "Masquer" : "Règles"}
                          onClick={() => setOpen(open === g.group ? null : g.group)}
                        />{" "}
                        <Button
                          accent
                          label="Supprimer"
                          onClick={() =>
                            confirmDeleteIn(
                              p,
                              { kind: "cluster" },
                              active,
                              `Supprimer le groupe ${g.group} et ses règles ?`,
                              () => p.ipc.invoke(IPC_ADMIN.fwGroupDelete, p.hostId, g.group),
                              () => {
                                if (open === g.group) setOpen(null);
                                reload();
                              },
                            )
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={{ marginTop: 8 }}>
              <Button primary label="Ajouter un groupe" onClick={() => setForm(Date.now())} />
            </div>
            {open !== null && (
              <RulesView
                key={`fw-group-rules:${open}`}
                p={p}
                scope={{ kind: "group", group: open }}
                fallbackDigest={digest}
                active={active}
              />
            )}
            {form !== null && (
              <GroupForm
                key={`fw-group-form:${form}`}
                p={p}
                onClose={() => setForm(null)}
                onSaved={() => {
                  setForm(null);
                  reload();
                }}
              />
            )}
          </>
        )}
      </LoadView>
    </div>
  );
}

/** Firewall of the datacenter and of each node. */
export function FirewallTab(p: AdminTabProps) {
  const [level, setLevel] = useState(DATACENTER);
  const scope: FwScope = level === DATACENTER ? { kind: "cluster" } : { kind: "node", node: level };
  return (
    <div>
      <Field label="Niveau">
        <Select
          value={level}
          options={[
            { value: DATACENTER, label: "Datacenter" },
            ...p.nodes.map((n) => ({ value: n, label: `Nœud ${n}` })),
          ]}
          onChange={(o) => o && setLevel(o.value)}
        />
      </Field>
      <FwProvider key={`fw-provider:${p.hostId}:${level}`}>
        <FirewallPanel ipc={p.ipc} hostId={p.hostId} scope={scope} />
        {level === DATACENTER && <GroupsView p={p} />}
      </FwProvider>
    </div>
  );
}
