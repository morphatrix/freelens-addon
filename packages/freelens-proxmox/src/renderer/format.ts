import type { GuestAction, HostState } from "../common/types";

const fr = (n: number) => n.toFixed(1).replace(".", ",");

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "-";
  if (bytes < 1024) return `${bytes} o`;
  const units = ["Kio", "Mio", "Gio", "Tio"];
  let v = bytes;
  let i = -1;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${fr(v)} ${units[i]}`;
}

export function formatUptime(seconds: number | undefined): string {
  if (!seconds) return "-";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} j ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${Math.floor(seconds)} s`;
}

/** Takes a ratio (PVE reports cpu as 0 to 1 of the allotted cores). */
export function formatPercent(ratio: number | undefined): string {
  return ratio === undefined ? "-" : `${fr(ratio * 100)} %`;
}

const TASK_TYPES: Record<string, string> = {
  qmstart: "Démarrage VM",
  qmshutdown: "Arrêt propre VM",
  qmstop: "Arrêt forcé VM",
  qmreboot: "Redémarrage VM",
  qmsuspend: "Suspension VM",
  qmresume: "Reprise VM",
  vzstart: "Démarrage CT",
  vzshutdown: "Arrêt propre CT",
  vzstop: "Arrêt forcé CT",
  vzreboot: "Redémarrage CT",
  vzsuspend: "Suspension CT",
  vzresume: "Reprise CT",
  vzdump: "Sauvegarde",
  aptupdate: "Mise à jour APT",
};

export const formatTaskType = (type: string): string => TASK_TYPES[type] ?? type;

const STATES: Record<string, string> = {
  running: "En marche",
  stopped: "Arrêtée",
  paused: "Suspendue",
  suspended: "Suspendue",
  online: "En ligne",
  available: "Disponible",
};

export const stateLabel = (status: string): string => STATES[status] ?? status;

export function stateColor(status: string): string {
  if (status === "running" || status === "online" || status === "available") return "var(--colorSuccess)";
  if (status === "stopped") return "var(--colorError)";
  return "var(--colorWarning)";
}

export function hostStatusColor(status: HostState["status"] | undefined): string {
  if (status === "up") return "var(--colorSuccess)";
  if (status === "down") return "var(--colorError)";
  return "var(--colorWarning)";
}

const ACTIONS: Record<GuestAction, string> = {
  start: "Démarrer",
  resume: "Reprendre",
  shutdown: "Arrêter proprement",
  reboot: "Redémarrer",
  suspend: "Suspendre",
  stop: "Forcer l'arrêt",
};

export const actionLabel = (a: GuestAction): string => ACTIONS[a];

/** Electron prefixes a rejected invoke with the channel; the user sees main's message only. */
export function errorMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "");
}
