import { describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({ Renderer: { Component: { ConfirmDialog: { open: vi.fn() } } } }));

import { snapshotConfirmMessage } from "./confirm";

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
