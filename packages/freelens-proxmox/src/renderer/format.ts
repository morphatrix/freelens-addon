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
  qmsnapshot: "Snapshot",
  vzsnapshot: "Snapshot",
  qmrollback: "Retour au snapshot",
  vzrollback: "Retour au snapshot",
  qmdelsnapshot: "Suppression de snapshot",
  vzdelsnapshot: "Suppression de snapshot",
  qmrestore: "Restauration",
  vzrestore: "Restauration",
  imgdel: "Suppression de sauvegarde",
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

/** Main's messages carry no accent; the UI shows them in French with accents. */
const UI_ERRORS: Record<string, string> = {
  "action invalide": "Action invalide.",
  "adresse ip invalide": "Adresse IP invalide.",
  "adresse requise": "Adresse requise.",
  "aucun invite selectionne": "Aucun invité sélectionné.",
  "aucune modification": "Aucune modification.",
  "ballooning invalide": "Ballooning invalide.",
  "bios invalide": "BIOS invalide.",
  "brouillon invalide": "Brouillon invalide.",
  "cles ssh invalides": "Clés SSH invalides.",
  "commentaire invalide": "Commentaire invalide.",
  "controleur scsi invalide": "Contrôleur SCSI invalide.",
  "description invalide": "Description invalide.",
  "digest invalide": "Digest invalide.",
  "disque invalide": "Disque invalide.",
  "hote inconnu": "Hôte inconnu.",
  "image iso invalide": "Image ISO invalide.",
  "machine invalide": "Machine invalide.",
  "memoire invalide": "Mémoire invalide.",
  "modele de conteneur invalide": "Modèle de conteneur invalide.",
  "modele de cpu invalide": "Modèle de CPU invalide.",
  "modification invalide": "Modification invalide.",
  "mot de passe invalide": "Mot de passe invalide.",
  "noeud cible invalide": "Nœud cible invalide.",
  "noeud invalide": "Nœud invalide.",
  "nom d hote invalide": "Nom d’hôte invalide.",
  "nom invalide": "Nom invalide.",
  "nombre de coeurs invalide": "Nombre de cœurs invalide.",
  "nombre de sockets invalide": "Nombre de sockets invalide.",
  "notes invalides": "Notes invalides.",
  "notes trop longues": "Notes trop longues.",
  "options invalides": "Options invalides.",
  "passerelle invalide": "Passerelle invalide.",
  "pont invalide": "Pont invalide.",
  "reponse inattendue de Proxmox": "Réponse inattendue de Proxmox.",
  "stockage invalide": "Stockage invalide.",
  "swap invalide": "Swap invalide.",
  "taille de disque invalide": "Taille de disque invalide.",
  "taille invalide": "Taille invalide.",
  "type de systeme invalide": "Type de système invalide.",
  "type invalide": "Type invalide.",
  "vlan invalide": "VLAN invalide.",
  "vmid invalide": "VMID invalide.",
  "volid invalide": "Volume invalide.",
  "refuse : volume introuvable": "Refusé : volume introuvable.",
  "refuse : utilisation inconnue": "Refusé : utilisation du volume inconnue.",
  "adresse invalide": "Adresse invalide.",
  "algorithme invalide": "Algorithme invalide.",
  "autostart invalide": "Démarrage automatique invalide.",
  "champ inconnu": "Champ inconnu.",
  "champ non applicable": "Champ non applicable.",
  "contenu invalide": "Contenu invalide.",
  "demande invalide": "Demande invalide.",
  "envoi annule": "Envoi annulé.",
  "envoi deja en cours": "Envoi déjà en cours.",
  "fichier introuvable": "Fichier introuvable.",
  "fichier modifie pendant l envoi": "Fichier modifié pendant l’envoi.",
  "identifiant d envoi invalide": "Identifiant d’envoi invalide.",
  "interface deja existante": "Interface déjà existante.",
  "interface inconnue": "Interface inconnue.",
  "interface invalide": "Interface invalide.",
  "mode de bond invalide": "Mode de bond invalide.",
  "mtu invalide": "MTU invalide.",
  "nom d interface invalide": "Nom d’interface invalide.",
  "nom de bond invalide": "Nom de bond invalide.",
  "nom de bridge invalide": "Nom de bridge invalide.",
  "nom de fichier invalide": "Nom de fichier invalide.",
  "nom de vlan invalide": "Nom de VLAN invalide.",
  "option invalide": "Option invalide.",
  "peripherique du vlan invalide": "Périphérique du VLAN invalide.",
  "slaves invalide": "Esclaves invalides.",
  "somme de controle invalide": "Somme de contrôle invalide.",
  "template inconnu": "Template inconnu.",
  "type d interface invalide": "Type d’interface invalide.",
  "type d interface non modifiable": "Type d’interface non modifiable.",
  "type d interface non supprimable": "Type d’interface non supprimable.",
  "url invalide": "URL invalide.",
  "vlan incoherent avec le nom": "VLAN incohérent avec le nom.",
  "vlan-id invalide": "Identifiant VLAN invalide.",
  "refuse : cette modification couperait l acces de cette connexion":
    "Refusé : cette modification couperait l’accès de cette connexion.",
  "confirmation d acces requise": "Confirmation d’accès requise.",
  "digest absent": "Digest absent, rechargez.",
  "expiration invalide": "Expiration invalide.",
  "utilisateur invalide": "Utilisateur invalide.",
  "groupe invalide": "Groupe invalide.",
  "role invalide": "Rôle invalide.",
  "jeton invalide": "Jeton invalide.",
  "parametre invalide": "Paramètre invalide.",
  "parametres invalides": "Paramètres invalides.",
  "privilege inconnu": "Privilège inconnu.",
  "role predefini en lecture seule": "Rôle prédéfini en lecture seule.",
  "acl invalide": "ACL invalide.",
  "chemin invalide": "Chemin invalide.",
  "beneficiaire invalide": "Bénéficiaire invalide.",
  "beneficiaire requis": "Bénéficiaire requis.",
  "position invalide": "Position invalide.",
  "alias invalide": "Alias invalide.",
  "ipset invalide": "IPSet invalide.",
  "limite invalide": "Limite invalide.",
  "debut invalide": "Début invalide.",
  "fin invalide": "Fin invalide.",
  "nombre de lignes invalide": "Nombre de lignes invalide.",
  "max_restart invalide": "max_restart invalide.",
  "max_relocate invalide": "max_relocate invalide.",
  "ressource invalide": "Ressource invalide.",
  "regle invalide": "Règle invalide.",
  "regle de groupe invalide": "Règle de groupe invalide.",
  "type de regle invalide": "Type de règle invalide.",
  "service inconnu": "Service inconnu.",
  "paquet invalide": "Paquet invalide.",
  "version invalide": "Version invalide.",
  "certificat invalide": "Certificat invalide.",
  "niveau invalide": "Niveau invalide.",
  "niveau de journal invalide": "Niveau de journal invalide.",
  "macro inconnue": "Macro inconnue.",
  "protocole invalide": "Protocole invalide.",
  "source invalide": "Source invalide.",
  "destination invalide": "Destination invalide.",
  "port invalide": "Port invalide.",
  "option inconnue": "Option inconnue.",
  "affinite invalide": "Affinité invalide.",
  "cle invalide": "Clé invalide.",
  "etat invalide": "État invalide.",
  "periode invalide": "Période invalide.",
  "identifiant de jeton invalide": "Identifiant de jeton invalide.",
  "empreinte TLS invalide": "Empreinte TLS invalide.",
  "session invalide": "Session invalide.",
  "ports invalide": "Ports invalides.",
  "refuse : les changements en attente ont change, rechargez":
    "Refusé : les changements en attente ont changé, rechargez.",
};

const UI_PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^hote inconnu: (.+)$/, (m) => `Hôte inconnu : ${m[1]}.`],
  [/^refuse : disque de l invite (.+)$/, (m) => `Refusé : disque de l’invité ${m[1]}.`],
  [/^refuse : volume utilise par (.+)$/, (m) => `Refusé : volume utilisé par ${m[1]}.`],
  [/^valeur invalide pour (.+)$/, (m) => `Valeur invalide pour ${m[1]}.`],
  [/^cle de configuration non autorisee: (.+)$/, (m) => `Clé de configuration non autorisée : ${m[1]}.`],
  [/^suppression non autorisee: (.+)$/, (m) => `Suppression non autorisée : ${m[1]}.`],
  [/^cle a la fois modifiee et supprimee: (.+)$/, (m) => `Clé à la fois modifiée et supprimée : ${m[1]}.`],
  [/^suppression en double: (.+)$/, (m) => `Suppression en double : ${m[1]}.`],
  [/^option (.+) invalide$/, (m) => `Option ${m[1]} invalide.`],
];

/** The message to show in a dialog: main's text without the IPC prefix, in accented French when it is known. */
export function uiError(e: unknown): string {
  const text = errorMessage(e);
  const known = Object.hasOwn(UI_ERRORS, text) ? UI_ERRORS[text] : undefined;
  if (known !== undefined) return known;
  for (const [re, fn] of UI_PATTERNS) {
    const m = text.match(re);
    if (m) return fn(m);
  }
  return text;
}

/**
 * Splits text into pieces of at most maxBytes UTF-8 bytes, in order, never inside a character
 * (a surrogate pair stays whole). maxBytes must be at least 4.
 */
export function splitUtf8(text: string, maxBytes: number): string[] {
  if (maxBytes < 4) throw new Error("maxBytes must be at least 4");
  const out: string[] = [];
  let start = 0;
  let size = 0;
  let i = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (size + n > maxBytes) {
      out.push(text.slice(start, i));
      start = i;
      size = 0;
    }
    size += n;
    i += ch.length;
  }
  if (i > start) out.push(text.slice(start, i));
  return out;
}
