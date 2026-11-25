import { describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({ Renderer: { Component: { ConfirmDialog: { open: vi.fn() } } } }));

import {
  backupDeleteMessage,
  deleteUnusedMessage,
  destroyTyped,
  detachMessage,
  jobDeleteMessage,
  migrateMessage,
  restoreConfirmMessage,
  snapshotConfirmMessage,
  templateMessage,
} from "./confirm";

import type { PveResource } from "../../common/types";

const vm: PveResource = { id: "qemu/101", type: "qemu", node: "pve", name: "web", status: "running", vmid: 101 };

describe("snapshotConfirmMessage", () => {
  it("asks before a rollback", () => {
    expect(snapshotConfirmMessage(vm, "rollback", "avant-maj")).toBe(
      "Revenir au snapshot avant-maj de qemu 101 (web) ? L'état actuel sera perdu.",
    );
  });

  it("asks before a deletion", () => {
    expect(snapshotConfirmMessage(vm, "delete", "avant-maj")).toBe(
      "Supprimer le snapshot avant-maj de qemu 101 (web) ?",
    );
  });
});

const volid = "local:backup/vzdump-qemu-101-2026_11_24-01_00_00.vma.zst";

describe("backupDeleteMessage", () => {
  it("names the archive", () => {
    expect(backupDeleteMessage(volid)).toBe(`Supprimer la sauvegarde ${volid} ? Cette opération est irréversible.`);
  });
});

describe("restoreConfirmMessage", () => {
  it("summarizes a restore to a free vmid", () => {
    expect(restoreConfirmMessage({ volid, kind: "qemu", vmid: 200, force: false })).toBe(
      `Restaurer ${volid} vers qemu 200 ?`,
    );
  });

  it("warns that an existing guest is replaced", () => {
    expect(
      restoreConfirmMessage({ volid, kind: "qemu", vmid: 101, replaces: { type: "qemu", name: "web" }, force: true }),
    ).toBe(`Restaurer ${volid} vers qemu 101 ? Le contenu de qemu 101 (web) sera remplacé.`);
  });
});

describe("jobDeleteMessage", () => {
  it("names the job and its schedule", () => {
    expect(jobDeleteMessage("backup-abc", "sun 01:00")).toBe("Supprimer le job de sauvegarde backup-abc (sun 01:00) ?");
  });
});

describe("disk confirmations", () => {
  it("says that a detached volume is kept", () => {
    expect(detachMessage(vm, "scsi1")).toBe(
      "Détacher scsi1 de qemu 101 (web) ? Le volume reste conservé comme disque non utilisé.",
    );
  });
  it("says that a deleted unused volume is destroyed", () => {
    expect(deleteUnusedMessage(vm, "unused0", "local-lvm:vm-101-disk-1")).toContain("Volume détruit");
  });
});

describe("templateMessage", () => {
  it("warns that the conversion is irreversible", () => {
    expect(templateMessage(vm)).toBe("Convertir qemu 101 (web) en modèle ? Cette opération est irréversible.");
  });
});

describe("migrateMessage", () => {
  it("names the nodes and the live mode", () => {
    expect(migrateMessage(vm, "pve2", false)).toBe("Migrer qemu 101 (web) de pve vers pve2 ?");
    expect(migrateMessage(vm, "pve2", true)).toContain("à chaud");
    expect(migrateMessage({ ...vm, type: "lxc" }, "pve2", true)).toContain("avec redémarrage");
  });
});

describe("destroyTyped", () => {
  it("requires the vmid", () => {
    expect(destroyTyped(101, " 101 ")).toBe(true);
    expect(destroyTyped(101, "10")).toBe(false);
    expect(destroyTyped(undefined, "")).toBe(false);
  });
});
