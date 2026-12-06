import { describe, expect, it } from "vitest";
import {
  actionLabel,
  errorMessage,
  formatBytes,
  formatPercent,
  formatTaskType,
  formatUptime,
  splitUtf8,
  stateLabel,
  uiError,
} from "./format";

describe("format", () => {
  it("formatBytes", () => {
    expect(formatBytes(undefined)).toBe("-");
    expect(formatBytes(0)).toBe("0 o");
    expect(formatBytes(512)).toBe("512 o");
    expect(formatBytes(2048)).toBe("2,0 Kio");
    expect(formatBytes(5 * 1024 ** 2)).toBe("5,0 Mio");
    expect(formatBytes(1.5 * 1024 ** 3)).toBe("1,5 Gio");
    expect(formatBytes(3 * 1024 ** 4)).toBe("3,0 Tio");
  });

  it("formatUptime", () => {
    expect(formatUptime(undefined)).toBe("-");
    expect(formatUptime(0)).toBe("-");
    expect(formatUptime(42)).toBe("42 s");
    expect(formatUptime(125)).toBe("2 min");
    expect(formatUptime(3 * 3600 + 120)).toBe("3 h 2 min");
    expect(formatUptime(2 * 86400 + 5 * 3600)).toBe("2 j 5 h");
  });

  it("formatPercent takes a ratio", () => {
    expect(formatPercent(undefined)).toBe("-");
    expect(formatPercent(0.1234)).toBe("12,3 %");
    expect(formatPercent(1)).toBe("100,0 %");
  });

  it("formatTaskType labels known types and keeps unknown ones", () => {
    expect(formatTaskType("qmstart")).toBe("Démarrage VM");
    expect(formatTaskType("vzshutdown")).toBe("Arrêt propre CT");
    expect(formatTaskType("vzdump")).toBe("Sauvegarde");
    expect(formatTaskType("aptupdate")).toBe("Mise à jour APT");
    expect(formatTaskType("srvreload")).toBe("srvreload");
    for (const t of [
      "qmstop",
      "qmreboot",
      "qmsuspend",
      "qmresume",
      "vzstart",
      "vzstop",
      "vzreboot",
      "vzsuspend",
      "vzresume",
      "qmshutdown",
    ]) {
      expect(formatTaskType(t)).not.toBe(t);
    }
  });

  it("formatTaskType labels snapshot and backup types", () => {
    const expected: Record<string, string> = {
      qmsnapshot: "Snapshot",
      vzsnapshot: "Snapshot",
      qmrollback: "Retour au snapshot",
      vzrollback: "Retour au snapshot",
      qmdelsnapshot: "Suppression de snapshot",
      vzdelsnapshot: "Suppression de snapshot",
      vzdump: "Sauvegarde",
      qmrestore: "Restauration",
      vzrestore: "Restauration",
      imgdel: "Suppression de sauvegarde",
    };
    for (const [t, label] of Object.entries(expected)) expect(formatTaskType(t)).toBe(label);
  });

  it("stateLabel", () => {
    expect(stateLabel("running")).toBe("En marche");
    expect(stateLabel("stopped")).toBe("Arrêtée");
    expect(stateLabel("paused")).toBe("Suspendue");
    expect(stateLabel("suspended")).toBe("Suspendue");
    expect(stateLabel("online")).toBe("En ligne");
    expect(stateLabel("available")).toBe("Disponible");
    expect(stateLabel("weird")).toBe("weird");
  });

  it("actionLabel", () => {
    expect(actionLabel("start")).toBe("Démarrer");
    expect(actionLabel("resume")).toBe("Reprendre");
    expect(actionLabel("shutdown")).toBe("Arrêter proprement");
    expect(actionLabel("reboot")).toBe("Redémarrer");
    expect(actionLabel("suspend")).toBe("Suspendre");
    expect(actionLabel("stop")).toBe("Forcer l'arrêt");
  });

  it("errorMessage strips the electron prefix", () => {
    expect(errorMessage(new Error("Error invoking remote method 'x': Error: boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
  });
});

describe("splitUtf8", () => {
  const bytes = (s: string) => Buffer.byteLength(s, "utf8");

  it("keeps short text whole and empty text empty", () => {
    expect(splitUtf8("abc", 8)).toEqual(["abc"]);
    expect(splitUtf8("", 8)).toEqual([]);
  });

  it("splits ASCII at the limit and rejoins to the original", () => {
    const parts = splitUtf8("abcdefghij", 4);
    expect(parts).toEqual(["abcd", "efgh", "ij"]);
  });

  it("never cuts an accented character at a chunk boundary", () => {
    const text = "aéaéaé";
    const parts = splitUtf8(text, 4);
    expect(parts.join("")).toBe(text);
    for (const p of parts) expect(bytes(p)).toBeLessThanOrEqual(4);
    expect(parts).toEqual(["aéa", "éa", "é"]);
  });

  it("never cuts an emoji, even a surrogate pair at a boundary", () => {
    const text = "a😀b😀😀";
    const parts = splitUtf8(text, 5);
    expect(parts.join("")).toBe(text);
    for (const p of parts) {
      expect(bytes(p)).toBeLessThanOrEqual(5);
      expect(p).not.toMatch(/[\ud800-\udbff]$/);
    }
    expect(parts).toEqual(["a😀", "b😀", "😀"]);
  });

  it("splits a paste larger than the main limit into ordered chunks that fit", () => {
    const text = "é😀x".repeat(40000);
    const parts = splitUtf8(text, 64 * 1024);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    for (const p of parts) expect(bytes(p)).toBeLessThanOrEqual(64 * 1024);
  });
});

describe("uiError", () => {
  it.each([
    ["valeur invalide pour net0", "Valeur invalide pour net0."],
    ["cle de configuration non autorisee: x", "Clé de configuration non autorisée : x."],
    ["suppression non autorisee: unused0", "Suppression non autorisée : unused0."],
    ["cle a la fois modifiee et supprimee: cores", "Clé à la fois modifiée et supprimée : cores."],
    ["suppression en double: cores", "Suppression en double : cores."],
    ["aucune modification", "Aucune modification."],
    ["modification invalide", "Modification invalide."],
    ["type invalide", "Type invalide."],
    ["mot de passe invalide", "Mot de passe invalide."],
    ["cles ssh invalides", "Clés SSH invalides."],
    ["nom d hote invalide", "Nom d’hôte invalide."],
    ["modele de conteneur invalide", "Modèle de conteneur invalide."],
    ["nombre de coeurs invalide", "Nombre de cœurs invalide."],
    ["memoire invalide", "Mémoire invalide."],
    ["pont invalide", "Pont invalide."],
    ["adresse ip invalide", "Adresse IP invalide."],
    ["passerelle invalide", "Passerelle invalide."],
    ["vmid invalide", "VMID invalide."],
    ["brouillon invalide", "Brouillon invalide."],
    [
      "refuse : cette modification couperait l acces de cette connexion",
      "Refusé : cette modification couperait l’accès de cette connexion.",
    ],
    ["confirmation d acces requise", "Confirmation d’accès requise."],
    ["digest absent", "Digest absent, rechargez."],
    ["expiration invalide", "Expiration invalide."],
    ["utilisateur invalide", "Utilisateur invalide."],
    ["groupe invalide", "Groupe invalide."],
    ["role invalide", "Rôle invalide."],
    ["jeton invalide", "Jeton invalide."],
    ["parametre invalide", "Paramètre invalide."],
    ["parametres invalides", "Paramètres invalides."],
    ["privilege inconnu", "Privilège inconnu."],
    ["role predefini en lecture seule", "Rôle prédéfini en lecture seule."],
    ["acl invalide", "ACL invalide."],
    ["chemin invalide", "Chemin invalide."],
    ["beneficiaire invalide", "Bénéficiaire invalide."],
    ["beneficiaire requis", "Bénéficiaire requis."],
    ["position invalide", "Position invalide."],
    ["alias invalide", "Alias invalide."],
    ["ipset invalide", "IPSet invalide."],
    ["limite invalide", "Limite invalide."],
    ["debut invalide", "Début invalide."],
    ["fin invalide", "Fin invalide."],
    ["nombre de lignes invalide", "Nombre de lignes invalide."],
    ["max_restart invalide", "max_restart invalide."],
    ["max_relocate invalide", "max_relocate invalide."],
    ["ressource invalide", "Ressource invalide."],
    ["regle invalide", "Règle invalide."],
    ["regle de groupe invalide", "Règle de groupe invalide."],
    ["type de regle invalide", "Type de règle invalide."],
    ["service inconnu", "Service inconnu."],
    ["paquet invalide", "Paquet invalide."],
    ["version invalide", "Version invalide."],
    ["certificat invalide", "Certificat invalide."],
    ["niveau invalide", "Niveau invalide."],
    ["niveau de journal invalide", "Niveau de journal invalide."],
    ["macro inconnue", "Macro inconnue."],
    ["protocole invalide", "Protocole invalide."],
    ["source invalide", "Source invalide."],
    ["destination invalide", "Destination invalide."],
    ["port invalide", "Port invalide."],
    ["option inconnue", "Option inconnue."],
    ["affinite invalide", "Affinité invalide."],
    ["cle invalide", "Clé invalide."],
    ["etat invalide", "État invalide."],
    ["periode invalide", "Période invalide."],
    ["identifiant de jeton invalide", "Identifiant de jeton invalide."],
    ["empreinte TLS invalide", "Empreinte TLS invalide."],
    ["session invalide", "Session invalide."],
    ["hote inconnu: h1", "Hôte inconnu : h1."],
  ])("maps %s", (raw, fr) => {
    expect(uiError(new Error(raw))).toBe(fr);
  });

  it("strips the electron prefix before mapping", () => {
    expect(uiError(new Error("Error invoking remote method 'x': Error: valeur invalide pour cores"))).toBe(
      "Valeur invalide pour cores.",
    );
  });

  it("keeps an unknown message as is", () => {
    expect(uiError(new Error("HTTP 500"))).toBe("HTTP 500");
    expect(uiError("boom")).toBe("boom");
  });
});
