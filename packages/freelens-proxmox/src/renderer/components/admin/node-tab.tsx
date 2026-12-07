import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { type AptUpdate, type NodeService, SERVICE_ACTIONS } from "../../../common/admin/node-admin";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import { formatBytes, formatPercent, formatUptime, uiError } from "../../format";
import { certExpiry, expiryLabel, isCriticalService, updatesSummary } from "../../node-view";
import { cell, errorStyle, Field, FormShell, LoadView, notifyError, useLoad } from "./access-shared";
import { JournalView } from "./journal-view";

import type { ChangeEvent } from "react";

import type { AdminTabProps } from "./admin-page";

const { Button, ConfirmDialog, Input, Notifications, Select } = Renderer.Component;

const SECTIONS = [
  ["summary", "Résumé"],
  ["services", "Services"],
  ["updates", "Mises à jour"],
  ["repos", "Dépôts"],
  ["certs", "Certificats"],
  ["journal", "Journal"],
] as const;

type Section = (typeof SECTIONS)[number][0] | "ceph";

const PROXY_WARNING = "pveproxy sera redémarré : la connexion à l’interface et à l’API sera brièvement coupée.";

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "-");
const used = (v: unknown): string => {
  const o = obj(v);
  const u = num(o.used);
  const t = num(o.total);
  return u === undefined || t === undefined ? "-" : `${formatBytes(u)} / ${formatBytes(t)}`;
};

function Summary({ p, node }: { p: AdminTabProps; node: string }) {
  const { load } = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.nodeStatus, p.hostId, node) as Promise<Record<string, unknown>>,
    [p.hostId, node],
  );
  return (
    <LoadView load={load}>
      {(s) => {
        const info = obj(s.cpuinfo);
        const rows: [string, string][] = [
          ["CPU", `${formatPercent(num(s.cpu))} (${text(info.cpus)} cœurs)`],
          ["Mémoire", used(s.memory)],
          ["Rootfs", used(s.rootfs)],
          ["Swap", used(s.swap)],
          ["Version", text(s.pveversion)],
          ["Uptime", formatUptime(num(s.uptime))],
        ];
        return (
          <table>
            <tbody>
              {rows.map(([k, v]) => (
                <tr key={`node-summary:${k}`}>
                  <td style={{ ...cell, color: "var(--textColorSecondary)" }}>{k}</td>
                  <td style={cell}>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        );
      }}
    </LoadView>
  );
}

const ACTION_LABELS: Record<string, string> = {
  start: "Démarrer",
  stop: "Arrêter",
  restart: "Redémarrer",
  reload: "Recharger",
};

function Services({ p, node }: { p: AdminTabProps; node: string }) {
  const { load, reload } = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.nodeServices, p.hostId, node) as Promise<NodeService[]>,
    [p.hostId, node],
  );
  const act = (s: NodeService, action: string) => {
    const critical = isCriticalService(s.name) && (action === "stop" || action === "restart");
    ConfirmDialog.open({
      message: (
        <div>
          <div>
            {ACTION_LABELS[action]} le service {s.name} sur {node} ?
          </div>
          {critical && (
            <div style={{ color: "var(--colorError)", marginTop: 8 }}>
              Attention : {s.name} porte la connexion ou le cluster. L’arrêter ou le redémarrer peut couper l’accès à
              l’hôte.
            </div>
          )}
        </div>
      ),
      labelOk: ACTION_LABELS[action] ?? action,
      labelCancel: "Annuler",
      ok: async () => {
        try {
          const upid = (await p.ipc.invoke(IPC_ADMIN.nodeServiceAction, p.hostId, node, s.name, action)) as string;
          if (p.onTask && upid.startsWith("UPID:")) p.onTask(upid, node);
          reload();
        } catch (e) {
          notifyError(e);
        }
      },
    });
  };
  return (
    <LoadView load={load}>
      {(rows) => (
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <tbody>
            {rows.map((s) => (
              <tr key={`node-service:${s.name}`}>
                <td style={cell}>{s.name}</td>
                <td style={cell}>{s.desc ?? ""}</td>
                <td style={cell}>{s.state ?? "-"}</td>
                <td style={{ ...cell, whiteSpace: "nowrap" }}>
                  {SERVICE_ACTIONS.map((a) => (
                    <span key={`node-service-action:${s.name}:${a}`}>
                      <Button outlined label={ACTION_LABELS[a] ?? a} onClick={() => act(s, a)} />{" "}
                    </span>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </LoadView>
  );
}

function Updates({ p, node }: { p: AdminTabProps; node: string }) {
  const { load, reload } = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.aptUpdates, p.hostId, node) as Promise<AptUpdate[]>,
    [p.hostId, node],
  );
  const [changelog, setChangelog] = useState<{ name: string; body: string } | { name: string; error: string } | null>(
    null,
  );
  const refresh = () =>
    ConfirmDialog.open({
      message: `Actualiser la liste des paquets sur ${node} (apt update, tâche longue) ?`,
      labelOk: "Actualiser",
      labelCancel: "Annuler",
      ok: async () => {
        try {
          const upid = (await p.ipc.invoke(IPC_ADMIN.aptRefresh, p.hostId, node)) as string;
          if (p.onTask) p.onTask(upid, node);
          reload();
        } catch (e) {
          notifyError(e);
        }
      },
    });
  const showChangelog = async (u: AptUpdate) => {
    try {
      const body = (await p.ipc.invoke(IPC_ADMIN.aptChangelog, p.hostId, node, u.name, u.version)) as string;
      setChangelog({ name: u.name, body });
    } catch (e) {
      setChangelog({ name: u.name, error: uiError(e) });
    }
  };
  return (
    <LoadView load={load}>
      {(rows) => {
        const sum = updatesSummary(rows);
        return (
          <div>
            <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 8 }}>
              <span>
                {sum.count} mise(s) à jour, dont {sum.security} de sécurité
              </span>
              <Button outlined label="Actualiser" onClick={refresh} />
            </div>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <tbody>
                {rows.map((u) => (
                  <tr key={`node-update:${u.name}`}>
                    <td style={cell}>{u.name}</td>
                    <td style={cell}>
                      {u.oldVersion ?? "-"} → {u.version ?? "-"}
                    </td>
                    <td style={cell}>{u.origin ?? ""}</td>
                    <td style={cell}>
                      <Button outlined label="Changelog" onClick={() => void showChangelog(u)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {changelog !== null && (
              <div style={{ marginTop: 8 }}>
                <div>
                  <strong>{changelog.name}</strong>{" "}
                  <Button outlined label="Fermer" onClick={() => setChangelog(null)} />
                </div>
                {"error" in changelog ? (
                  <div style={errorStyle}>{changelog.error}</div>
                ) : (
                  <pre style={{ maxHeight: 300, overflow: "auto", fontSize: 12, whiteSpace: "pre-wrap" }}>
                    {changelog.body}
                  </pre>
                )}
              </div>
            )}
          </div>
        );
      }}
    </LoadView>
  );
}

/** Read-only list of the apt repositories. */
function Repos({ p, node }: { p: AdminTabProps; node: string }) {
  const { load } = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.aptRepos, p.hostId, node) as Promise<Record<string, unknown>>,
    [p.hostId, node],
  );
  return (
    <LoadView load={load}>
      {(r) => {
        const files = Array.isArray(r.files) ? r.files.map(obj) : [];
        return (
          <div>
            {files.map((f, i) => {
              const repos = Array.isArray(f.repositories) ? f.repositories.map(obj) : [];
              return (
                <div key={`node-repo-file:${text(f.path)}:${i}`} style={{ marginBottom: 12 }}>
                  <strong>{text(f.path)}</strong>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <tbody>
                      {repos.map((repo, j) => (
                        <tr key={`node-repo:${text(f.path)}:${j}`}>
                          <td style={cell}>{repo.Enabled === 1 || repo.Enabled === true ? "actif" : "inactif"}</td>
                          <td style={cell}>{[repo.Types].flat().join(" ")}</td>
                          <td style={cell}>{[repo.URIs].flat().join(" ")}</td>
                          <td style={cell}>{[repo.Suites].flat().join(" ")}</td>
                          <td style={cell}>{[repo.Components].flat().join(" ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })}
          </div>
        );
      }}
    </LoadView>
  );
}

const readFile = (e: ChangeEvent<HTMLInputElement>, set: (v: string) => void): void => {
  const f = e.target.files?.[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => set(typeof r.result === "string" ? r.result : "");
  r.readAsText(f);
  e.target.value = "";
};

function CertForm({
  p,
  node,
  onClose,
  onDone,
}: {
  p: AdminTabProps;
  node: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [certificates, setCertificates] = useState("");
  const [key, setKey] = useState("");
  const [force, setForce] = useState(false);
  const close = () => {
    setKey("");
    onClose();
  };
  return (
    <FormShell
      title="Téléverser un certificat personnalisé"
      problem={certificates.trim() === "" ? "Le certificat est requis." : null}
      onClose={close}
      confirm={(run, cancel) =>
        ConfirmDialog.open({
          message: `Téléverser le certificat sur ${node} ? ${PROXY_WARNING} L’empreinte épinglée de l’hôte ne correspondra plus.`,
          labelOk: "Téléverser",
          labelCancel: "Annuler",
          ok: run,
          cancel,
        })
      }
      onSubmit={async () => {
        try {
          await p.ipc.invoke(IPC_ADMIN.certUpload, p.hostId, node, {
            certificates,
            ...(key.trim() !== "" ? { key } : {}),
            force,
          });
        } finally {
          setKey("");
        }
        Notifications.info("Certificat installé, pveproxy redémarré. Mettre à jour l’empreinte épinglée.");
        onDone();
      }}
    >
      <Field label="Certificat (PEM, chaîne complète)">
        <Input multiLine rows={5} value={certificates} onChange={setCertificates} />
      </Field>
      <input type="file" onChange={(e) => readFile(e, setCertificates)} />
      <Field label="Clé privée (PEM, vide pour garder l’actuelle)">
        <Input multiLine rows={5} value={key} onChange={setKey} />
      </Field>
      <input type="file" onChange={(e) => readFile(e, setKey)} />
      <label>
        <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} /> Écraser un certificat
        existant
      </label>
    </FormShell>
  );
}

function Certs({ p, node }: { p: AdminTabProps; node: string }) {
  const { load, reload } = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.certInfo, p.hostId, node) as Promise<Record<string, unknown>[]>,
    [p.hostId, node],
  );
  const [form, setForm] = useState<number | null>(null);
  const deleteCustom = () =>
    ConfirmDialog.open({
      message: `Supprimer le certificat personnalisé de ${node} ? ${PROXY_WARNING}`,
      labelOk: "Supprimer",
      labelCancel: "Annuler",
      ok: async () => {
        try {
          await p.ipc.invoke(IPC_ADMIN.certDeleteCustom, p.hostId, node);
          reload();
        } catch (e) {
          notifyError(e);
        }
      },
    });
  return (
    <LoadView load={load}>
      {(rows) => {
        const now = Math.floor(Date.now() / 1000);
        return (
          <div>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <tbody>
                {rows.map((c, i) => {
                  const file = text(c.filename);
                  const d = certExpiry([c], now)[0]?.daysLeft;
                  const end = num(c.notafter);
                  const expired = end !== undefined && end < now;
                  return (
                    <tr key={`node-cert:${file}:${i}`}>
                      <td style={cell}>{file}</td>
                      <td style={cell}>{text(c.subject)}</td>
                      <td style={cell}>{text(c.issuer)}</td>
                      <td style={{ ...cell, ...(d !== undefined && (expired || d < 30) ? errorStyle : {}) }}>
                        {end === undefined || d === undefined ? "-" : expiryLabel(d, end, now)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
              <Button primary label="Téléverser un certificat" onClick={() => setForm(Date.now())} />
              <Button accent label="Supprimer le personnalisé" onClick={deleteCustom} />
            </div>
            {form !== null && (
              <CertForm
                key={`node-cert-form:${form}`}
                p={p}
                node={node}
                onClose={() => setForm(null)}
                onDone={() => {
                  setForm(null);
                  reload();
                }}
              />
            )}
          </div>
        );
      }}
    </LoadView>
  );
}

function Ceph({ status }: { status: Record<string, unknown> }) {
  const health = obj(status.health);
  return (
    <div>
      <div>Santé : {text(health.status)}</div>
      <pre style={{ maxHeight: 420, overflow: "auto", fontSize: 12 }}>{JSON.stringify(status, null, 2)}</pre>
    </div>
  );
}

/** Node administration: summary, services, updates, repositories, certificates, journal and Ceph when present. */
export function NodeTab(p: AdminTabProps) {
  const [node, setNode] = useState(p.nodes[0] ?? "");
  const [section, setSection] = useState<Section>("summary");
  const ceph = useLoad(
    async () =>
      node === ""
        ? null
        : ((await p.ipc.invoke(IPC_ADMIN.cephStatus, p.hostId, node).catch(() => null)) as Record<
            string,
            unknown
          > | null),
    [p.hostId, node],
  );
  if (node === "") return <div>Aucun nœud.</div>;
  const cephStatus = ceph.load.status === "ok" ? ceph.load.data : null;
  const sections: readonly (readonly [Section, string])[] =
    cephStatus !== null ? [...SECTIONS, ["ceph", "Ceph"]] : SECTIONS;
  const current = section === "ceph" && cephStatus === null ? "summary" : section;
  return (
    <div>
      <Field label="Nœud">
        <Select
          value={node}
          options={p.nodes.map((n) => ({ value: n, label: n }))}
          onChange={(o) => o && setNode(o.value)}
        />
      </Field>
      <div style={{ display: "flex", gap: 8, margin: "12px 0", flexWrap: "wrap" }}>
        {sections.map(([k, label]) => (
          <Button
            key={`node-section:${k}`}
            primary={k === current}
            outlined={!(k === current)}
            label={label}
            onClick={() => setSection(k)}
          />
        ))}
      </div>
      <div key={`node-view:${p.hostId}:${node}:${current}`}>
        {current === "summary" && <Summary p={p} node={node} />}
        {current === "services" && <Services p={p} node={node} />}
        {current === "updates" && <Updates p={p} node={node} />}
        {current === "repos" && <Repos p={p} node={node} />}
        {current === "certs" && <Certs p={p} node={node} />}
        {current === "journal" && <JournalView p={p} node={node} />}
        {current === "ceph" && cephStatus !== null && <Ceph status={cephStatus} />}
      </div>
    </div>
  );
}
