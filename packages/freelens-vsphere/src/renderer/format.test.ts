import { describe, expect, it } from "vitest";
import {
  actionLabel,
  errorMessage,
  formatBytes,
  formatMhz,
  formatTaskName,
  formatTaskState,
  formatUptime,
  hostStatusLabel,
  objectState,
  uiError,
} from "./format";

import type { VsObject } from "../common/types";

describe("formatBytes", () => {
  it("uses binary units with a French decimal comma", () => {
    expect(formatBytes(undefined)).toBe("-");
    expect(formatBytes(0)).toBe("0 o");
    expect(formatBytes(512)).toBe("512 o");
    expect(formatBytes(2048)).toBe("2,0 Kio");
    expect(formatBytes(5 * 1024 ** 2)).toBe("5,0 Mio");
    expect(formatBytes(1.5 * 1024 ** 3)).toBe("1,5 Gio");
    expect(formatBytes(3 * 1024 ** 4)).toBe("3,0 Tio");
    expect(formatBytes(2 * 1024 ** 5)).toBe("2048,0 Tio");
  });
});

describe("formatMhz", () => {
  it("shows MHz below 1000 and GHz above", () => {
    expect(formatMhz(undefined)).toBe("-");
    expect(formatMhz(0)).toBe("0 MHz");
    expect(formatMhz(850)).toBe("850 MHz");
    expect(formatMhz(999.6)).toBe("1000 MHz");
    expect(formatMhz(1000)).toBe("1,0 GHz");
    expect(formatMhz(2450)).toBe("2,5 GHz");
    expect(formatMhz(41600)).toBe("41,6 GHz");
  });
});

describe("formatUptime", () => {
  it("gives the two largest units", () => {
    expect(formatUptime(undefined)).toBe("-");
    expect(formatUptime(0)).toBe("-");
    expect(formatUptime(42)).toBe("42 s");
    expect(formatUptime(125)).toBe("2 min");
    expect(formatUptime(3 * 3600 + 120)).toBe("3 h 2 min");
    expect(formatUptime(2 * 86400 + 5 * 3600)).toBe("2 j 5 h");
  });
});

describe("formatTaskName", () => {
  it("labels the known tasks in French", () => {
    const expected: Record<string, string> = {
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
    for (const [id, label] of Object.entries(expected)) expect(formatTaskName(id)).toBe(label);
  });

  it("keeps an unknown id as it is", () => {
    expect(formatTaskName("Datastore.refresh")).toBe("Datastore.refresh");
    expect(formatTaskName("")).toBe("-");
  });
});

describe("formatTaskState", () => {
  it("adds the progress of a running task", () => {
    expect(formatTaskState({ state: "running", progress: 42 })).toBe("En cours (42 %)");
    expect(formatTaskState({ state: "running" })).toBe("En cours");
    expect(formatTaskState({ state: "queued" })).toBe("En attente");
    expect(formatTaskState({ state: "success", progress: 100 })).toBe("Terminée");
    expect(formatTaskState({ state: "error" })).toBe("Échec");
  });
});

describe("objectState", () => {
  const vm = (p: Partial<VsObject>): VsObject => ({ id: "vm-1", kind: "vm", name: "a", ...p });
  it("labels VMs, hosts and datastores, and shows - when unknown", () => {
    expect(objectState(vm({ powerState: "poweredOn" })).label).toBe("Allumée");
    expect(objectState(vm({ powerState: "poweredOff" })).label).toBe("Éteinte");
    expect(objectState(vm({ powerState: "suspended" })).label).toBe("Suspendue");
    expect(objectState(vm({})).label).toBe("-");
    expect(objectState(vm({ connectionState: "disconnected" })).label).toBe("Déconnectée");
    const host = (p: Partial<VsObject>): VsObject => ({ id: "host-1", kind: "host", name: "h", ...p });
    expect(objectState(host({ connectionState: "connected" })).label).toBe("Connecté");
    expect(objectState(host({ connectionState: "connected", maintenance: true })).label).toBe("En maintenance");
    expect(objectState(host({ connectionState: "notResponding" })).label).toBe("Ne répond pas");
    expect(objectState({ id: "datastore-1", kind: "datastore", name: "d", accessible: false }).label).toBe(
      "Inaccessible",
    );
    expect(objectState({ id: "network-1", kind: "network", name: "n" }).label).toBe("-");
  });
});

describe("hostStatusLabel", () => {
  it("tells a refused password from a blocked connection", () => {
    expect(hostStatusLabel({ hostId: "a", status: "auth", error: "identifiants refuses" })).toBe("auth. refusée");
    expect(
      hostStatusLabel({ hostId: "a", status: "auth", error: "connexion bloquee apres un echec de login : timeout" }),
    ).toBe("connexion bloquée");
    expect(hostStatusLabel({ hostId: "a", status: "up" })).toBe("connecté");
    expect(hostStatusLabel(undefined)).toBe("connexion");
  });
});

describe("actionLabel", () => {
  it("labels every action", () => {
    expect(actionLabel("powerOn")).toBe("Démarrer");
    expect(actionLabel("powerOff")).toBe("Éteindre");
    expect(actionLabel("suspend")).toBe("Suspendre");
    expect(actionLabel("reset")).toBe("Réinitialiser");
    expect(actionLabel("shutdownGuest")).toBe("Arrêter l’invité");
    expect(actionLabel("rebootGuest")).toBe("Redémarrer l’invité");
    expect(actionLabel("enterMaintenance")).toBe("Entrer en maintenance");
    expect(actionLabel("exitMaintenance")).toBe("Sortir de maintenance");
  });
});

describe("uiError", () => {
  it("drops the IPC prefix", () => {
    expect(errorMessage(new Error("Error invoking remote method 'vm:action': Error: hote inconnu"))).toBe(
      "hote inconnu",
    );
  });

  it("shows a missing privilege with its id", () => {
    expect(uiError(new Error("Error invoking remote method 'vm:action': Error: droit manquant System.Read"))).toBe(
      "droit manquant : System.Read",
    );
    expect(uiError(new Error("droit manquant"))).toBe("droit manquant");
  });

  it("accents known messages and keeps unknown ones", () => {
    expect(uiError(new Error("identifiants refuses"))).toBe("identifiants refusés");
    expect(uiError(new Error("quelque chose"))).toBe("quelque chose");
    expect(uiError(new Error("hote supprime ou modifie"))).toBe("Hôte supprimé ou modifié.");
    expect(uiError(new Error("console refusee par l ESXi (HTTP 503)"))).toBe("Console refusée par l’ESXi (HTTP 503)");
  });
});

describe("console end reasons", () => {
  it("maps the detach and silence messages", () => {
    expect(uiError(new Error("console detachee"))).toBe("Console détachée dans une fenêtre");
    expect(uiError(new Error("ESXi muet (10.0.0.49:443)"))).toBe("L’ESXi ne répond pas sur la console");
  });
});
