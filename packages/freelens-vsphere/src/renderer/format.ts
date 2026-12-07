import { CONSOLE_DETACHED, CONSOLE_HOST_CHANGED, CONSOLE_REFUSED_PREFIX } from "../common/types";

import type { HostAction, HostState, VmAction, VsKind, VsObject, VsTask } from "../common/types";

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

const MIB = 1024 * 1024;

/** MiB as reported by the vCenter for memory. */
export const formatMiB = (mib: number | undefined): string => (mib === undefined ? "-" : formatBytes(mib * MIB));

export function formatMhz(mhz: number | undefined): string {
  if (mhz === undefined) return "-";
  if (mhz < 1000) return `${Math.round(mhz)} MHz`;
  return `${fr(mhz / 1000)} GHz`;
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

/** "used / total", or "-" when the total is unknown. */
export const usage = (used: string, total: string | undefined): string =>
  total === undefined || total === "-" ? used : `${used} / ${total}`;

export function formatDate(iso: string | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("fr-FR");
}

const TASK_NAMES: Record<string, string> = {
  "VirtualMachine.powerOn": "Démarrage",
  "VirtualMachine.powerOff": "Arrêt",
  "VirtualMachine.suspend": "Suspension",
  "VirtualMachine.reset": "Réinitialisation",
  "VirtualMachine.shutdownGuest": "Arrêt de l’invité",
  "VirtualMachine.rebootGuest": "Redémarrage de l’invité",
  "HostSystem.enterMaintenanceMode": "Entrée en maintenance",
  "HostSystem.exitMaintenanceMode": "Sortie de maintenance",
  "VirtualMachine.createSnapshot": "Création d’un snapshot",
  "VirtualMachine.reconfigure": "Reconfiguration",
};

export const formatTaskName = (descriptionId: string): string =>
  descriptionId === "" ? "-" : Object.hasOwn(TASK_NAMES, descriptionId) ? TASK_NAMES[descriptionId]! : descriptionId;

const TASK_STATES: Record<VsTask["state"], string> = {
  queued: "En attente",
  running: "En cours",
  success: "Terminée",
  error: "Échec",
};

export function formatTaskState(t: Pick<VsTask, "state" | "progress">): string {
  const label = TASK_STATES[t.state] ?? t.state;
  return t.state === "running" && t.progress !== undefined ? `${label} (${t.progress} %)` : label;
}

export function taskStateColor(state: VsTask["state"]): string | undefined {
  if (state === "success") return "var(--colorSuccess)";
  if (state === "error") return "var(--colorError)";
  return "var(--colorWarning)";
}

export const KIND_LABEL: Record<VsKind, string> = {
  datacenter: "Datacenter",
  folder: "Dossier",
  cluster: "Cluster",
  computeResource: "Ressource de calcul",
  host: "Hôte",
  resourcePool: "Pool de ressources",
  vapp: "vApp",
  vm: "VM",
  datastore: "Stockage",
  network: "Réseau",
};

export interface ObjectState {
  label: string;
  color?: string;
}

const OK = "var(--colorSuccess)";
const KO = "var(--colorError)";
const WARN = "var(--colorWarning)";

/** State shown for an object; "-" when the vCenter did not report it. */
export function objectState(o: VsObject): ObjectState {
  if (o.kind === "vm") {
    if (o.connectionState && o.connectionState !== "connected") {
      const label =
        o.connectionState === "disconnected"
          ? "Déconnectée"
          : o.connectionState === "orphaned"
            ? "Orpheline"
            : o.connectionState === "inaccessible"
              ? "Inaccessible"
              : o.connectionState;
      return { label, color: KO };
    }
    if (o.powerState === "poweredOn") return { label: "Allumée", color: OK };
    if (o.powerState === "poweredOff") return { label: "Éteinte", color: KO };
    if (o.powerState === "suspended") return { label: "Suspendue", color: WARN };
    return { label: "-" };
  }
  if (o.kind === "host") {
    if (o.connectionState === "notResponding") return { label: "Ne répond pas", color: KO };
    if (o.connectionState === "disconnected") return { label: "Déconnecté", color: KO };
    if (o.maintenance) return { label: "En maintenance", color: WARN };
    if (o.connectionState === "connected") return { label: "Connecté", color: OK };
    return { label: o.connectionState ?? "-" };
  }
  if (o.kind === "datastore") {
    if (o.accessible === true) return { label: "Accessible", color: OK };
    if (o.accessible === false) return { label: "Inaccessible", color: KO };
  }
  return { label: "-" };
}

export function hostStatusColor(status: HostState["status"] | undefined): string {
  if (status === "up") return OK;
  if (status === "down" || status === "auth") return KO;
  return WARN;
}

/** Short label of a vCenter connection; an auth state tells a refused password from a blocked connection. */
export function hostStatusLabel(state: HostState | undefined): string {
  switch (state?.status) {
    case "up":
      return "connecté";
    case "down":
      return "injoignable";
    case "auth":
      return state.error?.startsWith("identifiants refuses") ? "auth. refusée" : "connexion bloquée";
    default:
      return "connexion";
  }
}

const ACTIONS: Record<VmAction | HostAction, string> = {
  powerOn: "Démarrer",
  powerOff: "Éteindre",
  suspend: "Suspendre",
  reset: "Réinitialiser",
  shutdownGuest: "Arrêter l’invité",
  rebootGuest: "Redémarrer l’invité",
  enterMaintenance: "Entrer en maintenance",
  exitMaintenance: "Sortir de maintenance",
};

export const actionLabel = (a: VmAction | HostAction): string => ACTIONS[a];

/** Electron prefixes a rejected invoke with the channel; the user sees main's message only. */
export function errorMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "");
}

/** Main's messages carry no accent; the UI shows them with accents when they are known. */
const UI_ERRORS: Record<string, string> = {
  "identifiants refuses": "identifiants refusés",
  "hote inconnu": "Hôte inconnu.",
  "mot de passe requis": "Mot de passe requis : l’adresse, le port ou l’utilisateur a changé.",
  "mot de passe absent": "Mot de passe absent : modifiez l’hôte pour le saisir.",
  "session fermee": "Session fermée, réessayez.",
  "enregistrement en cours": "Enregistrement en cours, réessayez.",
  "tache introuvable": "Tâche introuvable.",
  "reponse inattendue du vCenter": "Réponse inattendue du vCenter.",
  "empreinte TLS invalide": "Empreinte TLS invalide.",
  "adresse invalide": "Adresse invalide.",
  "port invalide": "Port invalide.",
  "nom requis": "Nom requis.",
  "action invalide": "Action invalide.",
  "connexion bloquee": "Connexion bloquée.",
  "session arretee": "Session arrêtée.",
  "extension desactivee": "Extension désactivée.",
  "fenetre console indisponible": "Fenêtre console indisponible.",
  "nom de VM invalide": "Nom de VM invalide.",
  [CONSOLE_HOST_CHANGED]: "Hôte supprimé ou modifié.",
  [CONSOLE_DETACHED]: "Console détachée dans une fenêtre",
  "fenetre inconnue": "Fenêtre inconnue.",
  "chemin de datastore invalide": "Chemin de datastore invalide.",
  "identifiant de datastore invalide": "Identifiant de datastore invalide.",
  "suppression refusee: une VM enregistree utilise ce fichier ou ce dossier":
    "Suppression refusée : une VM enregistrée utilise ce fichier ou ce dossier.",
  "televersement refuse: une VM enregistree utilise ce fichier":
    "Téléversement refusé : une VM enregistrée utilise ce fichier.",
  "nom de fichier reserve aux VM": "Nom de fichier réservé aux VM.",
  "suppression de dossier de VM refusee sur un datastore vSAN ou vVol":
    "Suppression de dossier de VM refusée sur un datastore vSAN ou vVol.",
  "suppression refusee: dossier systeme du datastore": "Suppression refusée : dossier système du datastore.",
  "suppression refusee: liste des VM du datastore illisible":
    "Suppression refusée : la liste des VM du datastore est illisible.",
  "un dossier porte deja ce nom": "Un dossier porte déjà ce nom.",
  "fichier introuvable": "Fichier introuvable.",
  "un dossier ne se telecharge pas": "Un dossier ne se télécharge pas.",
  "dossier trop volumineux pour verifier l existence du fichier":
    "Dossier trop volumineux pour vérifier l’existence du fichier.",
  "le fichier local n est pas un fichier": "Le fichier local n’est pas un fichier.",
  "datastore introuvable": "Datastore introuvable.",
  "navigateur de datastore introuvable": "Navigateur de datastore introuvable.",
  "suppression refusee: fichiers d une VM du datastore illisibles":
    "Suppression refusée : les fichiers des VM du datastore sont illisibles.",
  "delai depasse en attendant vCenter": "Délai dépassé en attendant le vCenter.",
  "trop de transferts en cours": "Trop de transferts en cours.",
  "gestionnaire de fichiers indisponible sur ce serveur": "Gestionnaire de fichiers indisponible sur ce serveur.",
  "confirmation expiree": "Confirmation expirée : recommencez le téléversement.",
  "hote modifie pendant l operation": "Hôte modifié pendant l’opération.",
  "nom de role invalide, 1 a 80 caracteres": "Nom de rôle invalide, 1 à 80 caractères.",
  "un role porte deja ce nom": "Un rôle porte déjà ce nom.",
  "role introuvable": "Rôle introuvable.",
  "role systeme en lecture seule": "Rôle système en lecture seule.",
  "identifiant de role invalide": "Identifiant de rôle invalide.",
  "liste de privileges invalide": "Liste de privilèges invalide.",
  "privilege invalide": "Privilège invalide.",
  "retrait refuse : role utilise par des permissions":
    "Retrait refusé : le rôle est utilisé par des permissions. Retirez-les d’abord.",
  "utilisateur ou groupe invalide, 1 a 256 caracteres": "Utilisateur ou groupe invalide, 1 à 256 caractères.",
  "identifiant d objet invalide": "Identifiant d’objet invalide.",
  "parametre invalide": "Paramètre invalide.",
  "perte d acces possible : confirmation requise":
    "Vous risquez de perdre l’accès à ce vCenter : confirmation requise.",
  "identifiant d alarme invalide": "Identifiant d’alarme invalide.",
  "gestionnaire d alarmes indisponible": "Gestionnaire d’alarmes indisponible sur ce serveur.",
  "gestionnaire de licences indisponible": "Gestionnaire de licences indisponible sur ce serveur.",
  "session expiree ou droit manquant": "Session expirée ou droit manquant.",
};

const UI_PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^droit manquant (\S+)$/, (m) => `droit manquant : ${m[1]}`],
  [
    /^connexion bloquee apres un echec d[eu] login ?: (.*)$/,
    (m) => `Connexion bloquée après un échec du login : ${m[1]}`,
  ],
  [new RegExp(`^${CONSOLE_REFUSED_PREFIX} \\(HTTP (\\d+)\\)$`), (m) => `Console refusée par l’ESXi (HTTP ${m[1]})`],
  [/^connexion impossible: (.+)$/, (m) => `Connexion impossible : ${m[1]}`],
  [/^ESXi muet \((.+)\)$/, () => "L’ESXi ne répond pas sur la console"],
  [/^un fichier nomme (.+) existe deja$/, (m) => `Un fichier nommé ${m[1]} existe déjà.`],
  [/^faute vCenter (\S+): (.+)$/, (m) => `Refus du vCenter (${m[1]}) : ${m[2]}`],
  [/^faute vCenter (\S+)$/, (m) => `Refus du vCenter (${m[1]})`],
  [/^privilege inconnu : (.+)$/, (m) => `Privilège inconnu : ${m[1]}`],
  [/^timeout apres (\d+) ms$/, (m) => `Délai dépassé (${m[1]} ms)`],
];

/** The message to show: main's text without the IPC prefix, accented when it is known. */
export function uiError(e: unknown): string {
  const text = errorMessage(e);
  if (Object.hasOwn(UI_ERRORS, text)) return UI_ERRORS[text]!;
  for (const [re, fn] of UI_PATTERNS) {
    const m = text.match(re);
    if (m) return fn(m);
  }
  return text;
}
