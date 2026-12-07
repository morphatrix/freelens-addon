// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

const notifyError = vi.fn();

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({ label, disabled, onClick }: { label?: string; disabled?: boolean; onClick?: () => void }) => (
        <button type="button" disabled={disabled} onClick={onClick}>
          {label}
        </button>
      ),
      Dialog: ({ children }: { children: unknown }) => <div>{children as never}</div>,
      Notifications: { error: (m: string) => notifyError(m), ok: () => undefined },
    },
  },
}));

import { IPC } from "../../common/types";
import { VsphereStore } from "../store";
import { CreateVmWizard, hardwareError, initialDraft, stepError, toRequest } from "./create-vm-wizard";

import type { VsObject } from "../../common/types";

afterEach(() => {
  cleanup();
  notifyError.mockReset();
});

const objs: VsObject[] = [
  { id: "datacenter-2", kind: "datacenter", name: "DC" },
  { id: "host-9", kind: "host", name: "esx9", parent: "domain-c8", connectionState: "connected", maintenance: false },
  { id: "datastore-13", kind: "datastore", name: "ds13", accessible: true },
  { id: "datastore-14", kind: "datastore", name: "ds14", accessible: true },
  { id: "network-12", kind: "network", name: "VM Network" },
];

function setup(create: () => unknown = () => "task-7") {
  const invoke = vi.fn(async (ch: string) =>
    ch === IPC.hostVisible
      ? { datastores: ["datastore-13"], networks: ["network-12"] }
      : ch === IPC.vmCreate
        ? create()
        : undefined,
  );
  const store = new VsphereStore();
  runInAction(() => {
    store.selectedHostId = "a";
    store.objects = objs;
    store.tree = [
      {
        id: "datacenter-2",
        kind: "datacenter",
        name: "DC",
        children: objs.slice(1).map((o) => ({ id: o.id, kind: o.kind, name: o.name, children: [] })),
      },
    ];
  });
  const onTask = vi.fn();
  const onClose = vi.fn();
  render(
    <CreateVmWizard
      store={store}
      ipc={{ invoke, listen: () => () => undefined }}
      hostId="a"
      dcId="datacenter-2"
      dcName="DC"
      onClose={onClose}
      onTask={onTask}
    />,
  );
  return { invoke, onTask, onClose };
}

const button = (label: string) => screen.getByText(label) as HTMLButtonElement;

describe("validation", () => {
  it("checks every step", () => {
    const d = initialDraft();
    expect(stepError(0, d)).toMatch(/Nom/);
    expect(stepError(0, { ...d, name: "web" })).toBeUndefined();
    expect(stepError(0, { ...d, name: "web", guestId: "evil" })).toMatch(/système/);
    expect(stepError(1, d)).toMatch(/hôte/);
    expect(stepError(2, d)).toMatch(/datastore/);
    expect(hardwareError(d)).toBeUndefined();
    expect(hardwareError({ ...d, cpus: "3", coresPerSocket: "2" })).toMatch(/diviser/);
    expect(hardwareError({ ...d, cpus: "0" })).toMatch(/CPU/);
    expect(hardwareError({ ...d, memoryMB: "4097" })).toMatch(/Mémoire/);
    expect(hardwareError({ ...d, diskGB: "x" })).toMatch(/Disque/);
    expect(hardwareError({ ...d, iso: "[a] ../x.iso" })).toMatch(/ISO/);
    expect(hardwareError({ ...d, iso: "[ds] a/b.iso" })).toBeUndefined();
  });

  it("builds the request without empty options", () => {
    const d = { ...initialDraft(), name: " web ", hostRef: "host-9", datastoreRef: "datastore-13" };
    expect(toRequest(d)).toEqual({
      name: "web",
      guestId: "debian12_64Guest",
      hostRef: "host-9",
      datastoreRef: "datastore-13",
      cpus: 2,
      coresPerSocket: 1,
      memoryMB: 4096,
      diskGB: 20,
    });
  });
});

describe("CreateVmWizard", () => {
  it("goes through the five steps and creates", async () => {
    const { invoke, onTask, onClose } = setup();
    expect(button("Suivant").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "web" } });
    fireEvent.change(screen.getByLabelText("Système invité"), { target: { value: "ubuntu64Guest" } });
    fireEvent.click(button("Suivant"));
    expect(button("Suivant").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Hôte"), { target: { value: "host-9" } });
    fireEvent.click(button("Suivant"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.hostVisible, "a", "host-9"));
    await waitFor(() => expect(screen.queryByText("ds14")).toBeNull());
    expect(screen.getByText("ds13")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Datastore"), { target: { value: "datastore-13" } });
    fireEvent.click(button("Suivant"));
    fireEvent.change(screen.getByLabelText("CPU"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Cœurs par socket"), { target: { value: "2" } });
    expect(button("Suivant").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Cœurs par socket"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Réseau"), { target: { value: "network-12" } });
    fireEvent.click(button("Suivant"));
    expect(screen.getByLabelText("Résumé").textContent).toContain("VM Network");
    fireEvent.click(button("Créer"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmCreate, "a", "datacenter-2", {
        name: "web",
        guestId: "ubuntu64Guest",
        hostRef: "host-9",
        datastoreRef: "datastore-13",
        cpus: 3,
        coresPerSocket: 1,
        memoryMB: 4096,
        diskGB: 20,
        networkRef: "network-12",
      }),
    );
    await waitFor(() => expect(onTask).toHaveBeenCalledWith("task-7"));
    expect(onClose).toHaveBeenCalled();
  });

  it("stays open and reports the error when creation fails", async () => {
    const { onClose } = setup(() => {
      throw new Error("refuse");
    });
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "web" } });
    fireEvent.click(button("Suivant"));
    fireEvent.change(screen.getByLabelText("Hôte"), { target: { value: "host-9" } });
    fireEvent.click(button("Suivant"));
    await waitFor(() => expect(screen.getByText("ds13")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Datastore"), { target: { value: "datastore-13" } });
    fireEvent.click(button("Suivant"));
    fireEvent.click(button("Suivant"));
    fireEvent.click(button("Créer"));
    await waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });
});
