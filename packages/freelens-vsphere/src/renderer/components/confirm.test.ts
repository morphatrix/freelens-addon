import { describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({ Renderer: { Component: { ConfirmDialog: { open: vi.fn() } } } }));

import { confirmMessage, maintenanceWarning } from "./confirm";

import type { VsObject } from "../../common/types";

const vm: VsObject = { id: "vm-1", kind: "vm", name: "web", powerState: "poweredOn" };
const esx: VsObject = { id: "host-1", kind: "host", name: "esx1" };

describe("confirmMessage", () => {
  it("names the action and the VM", () => {
    expect(confirmMessage(vm, "powerOff")).toBe("Éteindre la VM « web » ?");
    expect(confirmMessage(vm, "shutdownGuest")).toBe("Arrêter l’invité de la VM « web » ?");
    expect(confirmMessage(vm, "rebootGuest")).toBe("Redémarrer l’invité de la VM « web » ?");
    expect(confirmMessage(vm, "reset")).toBe("Réinitialiser la VM « web » ?");
    expect(confirmMessage(vm, "suspend")).toBe("Suspendre la VM « web » ?");
  });

  it("names the host for maintenance", () => {
    expect(confirmMessage(esx, "enterMaintenance")).toBe("Mettre l’hôte « esx1 » en maintenance ?");
  });
});

describe("maintenanceWarning", () => {
  it("warns that the task waits for the VMs on a host without DRS", () => {
    expect(maintenanceWarning(2, false)).toBe(
      "Cet hôte n’est pas dans un cluster DRS : la tâche attendra que ses 2 VM allumées soient arrêtées ou déplacées.",
    );
  });

  it("speaks of one VM in the singular", () => {
    expect(maintenanceWarning(1, false)).toBe(
      "Cet hôte n’est pas dans un cluster DRS : la tâche attendra que sa VM allumée soit arrêtée ou déplacée.",
    );
  });

  it("says nothing in a cluster or without powered-on VMs", () => {
    expect(maintenanceWarning(2, true)).toBeUndefined();
    expect(maintenanceWarning(0, false)).toBeUndefined();
  });
});
