// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

const confirmOpen = vi.fn();
const notifyError = vi.fn();
const notifyOk = vi.fn();

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({
        label,
        disabled,
        title,
        onClick,
      }: {
        label?: string;
        disabled?: boolean;
        title?: string;
        onClick?: () => void;
      }) => (
        <button type="button" disabled={disabled} title={title} onClick={onClick}>
          {label}
        </button>
      ),
      Notifications: { error: (m: string) => notifyError(m), ok: (m: string) => notifyOk(m) },
      ConfirmDialog: { open: (o: unknown) => confirmOpen(o) },
    },
  },
}));

import { act } from "@testing-library/react";
import { IPC, VM_PRIVILEGE } from "../../common/types";
import { VsphereStore } from "../store";
import { VmHardwareSection } from "./vm-hardware";

import type { VmHardware, VsObject } from "../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const vm: VsObject = { id: "vm-1", kind: "vm", name: "web", powerState: "poweredOff" };
const hardware = (over: Partial<VmHardware> = {}): VmHardware => ({
  poweredOn: false,
  template: false,
  numCPU: 2,
  coresPerSocket: 1,
  memoryMB: 2048,
  cpuHotAdd: false,
  memoryHotAdd: false,
  disks: [
    {
      key: 2000,
      label: "Hard disk 1",
      capacityKB: 10 * 1048576,
      fileName: "[ds] web/web.vmdk",
      controllerKey: 1000,
      unitNumber: 0,
      hasSnapshots: false,
    },
  ],
  nics: [
    {
      key: 4000,
      label: "Network adapter 1",
      network: { kind: "standard", ref: "network-1", name: "LAN" },
      connected: true,
    },
  ],
  cdroms: [{ key: 16000, label: "CD/DVD drive 1", connected: false }],
  ...over,
});

function setup(hw: VmHardware = hardware(), o: VsObject = vm) {
  const invoke = vi.fn(async (ch: string) => (ch === IPC.vmHardware ? hw : "task-1"));
  const ipc = { invoke, listen: () => () => undefined };
  const store = new VsphereStore();
  runInAction(() => (store.selectedHostId = "a"));
  vi.spyOn(store, "networksOf").mockReturnValue([
    { id: "network-1", kind: "network", name: "LAN", netKind: "standard" },
    { id: "dvportgroup-2", kind: "network", name: "DMZ", netKind: "distributed" },
  ]);
  const onTask = vi.fn();
  render(<VmHardwareSection store={store} ipc={ipc} hostId="a" vm={o} onTask={onTask} />);
  return { invoke, store, onTask };
}

const button = (label: string) => screen.getByText(label) as HTMLButtonElement;
const submit = (label: string) =>
  screen.getAllByText(label).find((b) => (b as HTMLButtonElement).type === "submit") as HTMLButtonElement;

describe("VmHardwareSection", () => {
  it("disables Agrandir on a disk with snapshots", async () => {
    const base = hardware();
    const d0 = base.disks[0]!;
    setup(hardware({ disks: [{ ...d0, hasSnapshots: true }] }));
    const b = await screen.findByRole("button", { name: "Agrandir" });
    expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(b.getAttribute("title")).toMatch(/snapshots/);
  });
  it("warns about a pending VM question and the locked CD hint when powered on", async () => {
    setup(
      hardware({
        poweredOn: true,
        question: { id: "7", text: "CD door locked", choices: ["Cancel", "Yes"] },
        cdroms: [{ key: 16000, label: "CD/DVD drive 1", iso: "[ds] a/x.iso", connected: true }],
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /La VM attend une réponse : CD door locked.*vSphere/,
    );
    expect(screen.getByText(/l’invité peut verrouiller le lecteur/)).toBeTruthy();
  });
  it("shows no CD hint and no warning when powered off", async () => {
    setup(hardware({ cdroms: [{ key: 16000, label: "CD/DVD drive 1", connected: false }] }));
    await screen.findByText(/CD\/DVD drive 1/);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/verrouiller le lecteur/)).toBeNull();
  });
  it("shows the hardware read from main", async () => {
    setup();
    expect(await screen.findByText("CPU : 2 vCPU (1 cœur par socket)")).toBeTruthy();
    expect(screen.getByText("Mémoire : 2048 Mio")).toBeTruthy();
    expect(screen.getByText("Hard disk 1 : 10 Gio ([ds] web/web.vmdk)")).toBeTruthy();
    expect(screen.getByText("Network adapter 1 : LAN (connectée)")).toBeTruthy();
    expect(screen.getByText("CD/DVD drive 1 : aucun")).toBeTruthy();
  });

  it("edits the CPU, refusing a cores count that is not a divisor", async () => {
    const { invoke, onTask } = setup();
    await screen.findByText("Modifier le CPU");
    fireEvent.click(button("Modifier le CPU"));
    fireEvent.change(screen.getByLabelText("vCPU (1 à 128)"), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText("Cœurs par socket (diviseur du nombre de vCPU, ou auto)"), {
      target: { value: "3" },
    });
    expect(submit("Appliquer").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Cœurs par socket (diviseur du nombre de vCPU, ou auto)"), {
      target: { value: "2" },
    });
    fireEvent.click(submit("Appliquer"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", {
        kind: "cpu",
        numCPU: 4,
        coresPerSocket: 2,
      }),
    );
    await waitFor(() => expect(onTask).toHaveBeenCalledWith("task-1"));
  });

  it("shows auto for 0 cores per socket and allows choosing it back", async () => {
    const { invoke } = setup(hardware({ coresPerSocket: 0 }));
    expect(await screen.findByText("CPU : 2 vCPU (cœurs par socket : auto)")).toBeTruthy();
    fireEvent.click(button("Modifier le CPU"));
    const cores = screen.getByLabelText("Cœurs par socket (diviseur du nombre de vCPU, ou auto)") as HTMLInputElement;
    expect(cores.value).toBe("auto");
    fireEvent.change(screen.getByLabelText("vCPU (1 à 128)"), { target: { value: "3" } });
    fireEvent.click(submit("Appliquer"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", {
        kind: "cpu",
        numCPU: 3,
        coresPerSocket: 0,
      }),
    );
  });

  it("edits the memory by multiples of 4 only", async () => {
    const { invoke } = setup();
    await screen.findByText("Modifier la mémoire");
    fireEvent.click(button("Modifier la mémoire"));
    const input = screen.getByLabelText("Mémoire (Mio, multiple de 4, 128 à 1048576)");
    fireEvent.change(input, { target: { value: "4097" } });
    expect(submit("Appliquer").disabled).toBe(true);
    fireEvent.change(input, { target: { value: "4096" } });
    fireEvent.click(submit("Appliquer"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", { kind: "memory", memoryMB: 4096 }),
    );
  });

  it("makes CPU and memory read-only on a powered-on VM without hot-add", async () => {
    setup(hardware({ poweredOn: true }));
    await screen.findByText("Modifier le CPU");
    expect(button("Modifier le CPU").disabled).toBe(true);
    expect(button("Modifier la mémoire").title).toBe("à chaud : désactivé");
    expect(screen.getAllByText("à chaud : désactivé").length).toBe(2);
  });

  it("grows a disk only above its current size", async () => {
    const { invoke } = setup();
    await screen.findByText("Agrandir");
    fireEvent.click(button("Agrandir"));
    const input = screen.getByLabelText("Taille (Gio), 11 au minimum");
    fireEvent.change(input, { target: { value: "10" } });
    expect(submit("Agrandir").disabled).toBe(true);
    fireEvent.change(input, { target: { value: "20" } });
    fireEvent.click(submit("Agrandir"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", {
        kind: "diskGrow",
        key: 2000,
        capacityGB: 20,
      }),
    );
  });

  it("adds a disk", async () => {
    const { invoke } = setup();
    await screen.findByText("+ Ajouter un disque");
    fireEvent.click(button("+ Ajouter un disque"));
    fireEvent.change(screen.getByLabelText("Taille (Gio), 1 au minimum"), { target: { value: "5" } });
    fireEvent.click(submit("Ajouter"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", { kind: "diskAdd", capacityGB: 5 }),
    );
  });

  it("confirms a disk removal, the checkbox adding the file deletion", async () => {
    const { invoke } = setup();
    await screen.findByText("Hard disk 1 : 10 Gio ([ds] web/web.vmdk)");
    fireEvent.click(screen.getAllByText("Retirer")[0]!);
    expect(invoke).not.toHaveBeenCalledWith(IPC.vmReconfigure, expect.anything(), expect.anything(), expect.anything());
    const opts = confirmOpen.mock.calls[0]![0] as { message: React.ReactElement; ok: () => void };
    render(opts.message);
    expect(screen.getByText(/Le fichier reste sur le datastore/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("supprimer aussi le fichier"));
    expect(screen.getByText(/supprimer son fichier du datastore/)).toBeTruthy();
    await act(async () => opts.ok());
    expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", {
      kind: "diskRemove",
      key: 2000,
      deleteFile: true,
    });
  });

  it("changes the network of a card from the inventory", async () => {
    const { invoke } = setup();
    await screen.findByText("Changer de réseau");
    fireEvent.click(button("Changer de réseau"));
    expect(submit("Appliquer").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Réseau"), { target: { value: "dvportgroup-2" } });
    fireEvent.click(submit("Appliquer"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", {
        kind: "nicNetwork",
        key: 4000,
        network: "dvportgroup-2",
      }),
    );
  });

  it("adds and removes a network card (removal confirmed)", async () => {
    const { invoke } = setup();
    await screen.findByText("+ Ajouter une carte réseau");
    fireEvent.click(button("+ Ajouter une carte réseau"));
    fireEvent.change(screen.getByLabelText("Réseau"), { target: { value: "network-1" } });
    fireEvent.click(submit("Appliquer"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", { kind: "nicAdd", network: "network-1" }),
    );
    fireEvent.click(screen.getAllByText("Retirer")[1]!);
    const opts = confirmOpen.mock.calls[0]![0] as { ok: () => void };
    await act(async () => opts.ok());
    expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", { kind: "nicRemove", key: 4000 });
  });

  it("mounts an ISO by path, case-insensitive extension, and ejects", async () => {
    const hw = hardware({ cdroms: [{ key: 16000, label: "CD/DVD drive 1", iso: "[ds] a/x.iso", connected: true }] });
    const { invoke } = setup(hw);
    await screen.findByText("Éjecter");
    fireEvent.click(button("Éjecter"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", { kind: "cdEject", key: 16000 }),
    );
    fireEvent.click(button("Monter un ISO"));
    const input = screen.getByLabelText("Chemin de l’ISO");
    fireEvent.change(input, { target: { value: "[ds] ../x.iso" } });
    expect(submit("Monter").disabled).toBe(true);
    fireEvent.change(input, { target: { value: "[ds] iso/DISK.ISO" } });
    fireEvent.click(submit("Monter"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.vmReconfigure, "a", "vm-1", {
        kind: "cdIso",
        key: 16000,
        iso: "[ds] iso/DISK.ISO",
      }),
    );
  });

  it("disables buttons without privilege, with the tooltip", async () => {
    const { store } = setup();
    runInAction(() => (store.privileges = { "vm-1": { [VM_PRIVILEGE.diskAdd]: false } }));
    await screen.findByText("+ Ajouter un disque");
    await waitFor(() => {
      expect(button("+ Ajouter un disque").disabled).toBe(true);
      expect(button("+ Ajouter un disque").title).toBe(`droit manquant : ${VM_PRIVILEGE.diskAdd}`);
    });
  });

  it("is shown for a template too", async () => {
    setup(hardware({ template: true }), { ...vm, template: true });
    expect(await screen.findByText("Mémoire : 2048 Mio")).toBeTruthy();
  });

  it("disables every edit on a template, with the reason", async () => {
    setup(hardware({ template: true }), { ...vm, template: true });
    await screen.findByText("Modifier le CPU");
    for (const l of [
      "Modifier le CPU",
      "Modifier la mémoire",
      "Agrandir",
      "+ Ajouter un disque",
      "Changer de réseau",
      "+ Ajouter une carte réseau",
      "Monter un ISO",
    ]) {
      expect(button(l).disabled).toBe(true);
      expect(button(l).title).toBe("modèle : convertir en VM d’abord");
    }
    for (const b of screen.getAllByText("Retirer")) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("refuses a hot reduction and a cores change before submit", async () => {
    setup(hardware({ poweredOn: true, cpuHotAdd: true, memoryHotAdd: true }));
    await screen.findByText("Modifier le CPU");
    fireEvent.click(button("Modifier le CPU"));
    fireEvent.change(screen.getByLabelText("vCPU (1 à 128)"), { target: { value: "1" } });
    expect(screen.getByText("vCPU : réduction impossible à chaud")).toBeTruthy();
    expect(submit("Appliquer").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("vCPU (1 à 128)"), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText("Cœurs par socket (diviseur du nombre de vCPU, ou auto)"), {
      target: { value: "2" },
    });
    expect(screen.getByText("cœurs par socket : modification impossible à chaud")).toBeTruthy();
    expect(submit("Appliquer").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Cœurs par socket (diviseur du nombre de vCPU, ou auto)"), {
      target: { value: "1" },
    });
    expect(submit("Appliquer").disabled).toBe(false);
    cleanup();
    setup(hardware({ poweredOn: true, memoryHotAdd: true }));
    await screen.findByText("Modifier la mémoire");
    fireEvent.click(button("Modifier la mémoire"));
    fireEvent.change(screen.getByLabelText("Mémoire (Mio, multiple de 4, 128 à 1048576)"), {
      target: { value: "1024" },
    });
    expect(screen.getByText("Mémoire : réduction impossible à chaud")).toBeTruthy();
    expect(submit("Appliquer").disabled).toBe(true);
  });

  it("shows a re-read error above the stale data", async () => {
    let fail = false;
    const invoke = vi.fn(async (ch: string) => {
      if (ch === IPC.vmHardware) {
        if (fail) throw new Error("boom");
        return hardware();
      }
      return "task-1";
    });
    const store = new VsphereStore();
    runInAction(() => (store.selectedHostId = "a"));
    vi.spyOn(store, "networksOf").mockReturnValue([]);
    render(
      <VmHardwareSection
        store={store}
        ipc={{ invoke, listen: () => () => undefined }}
        hostId="a"
        vm={vm}
        onTask={vi.fn()}
      />,
    );
    await screen.findByText("Mémoire : 2048 Mio");
    fail = true;
    fireEvent.click(button("+ Ajouter un disque"));
    fireEvent.change(screen.getByLabelText("Taille (Gio), 1 au minimum"), { target: { value: "5" } });
    runInAction(() => (store.tasks = [{ key: "t9", descriptionId: "x", entityId: "vm-1", state: "success" } as never]));
    expect(await screen.findByText(/boom/)).toBeTruthy();
    expect(screen.getByText("Mémoire : 2048 Mio")).toBeTruthy();
  });

  it("ignores a confirmation callback while a change is running", async () => {
    let release: (v: string) => void = () => undefined;
    const invoke = vi.fn(async (ch: string) =>
      ch === IPC.vmHardware ? hardware() : new Promise<string>((r) => (release = r)),
    );
    const store = new VsphereStore();
    runInAction(() => (store.selectedHostId = "a"));
    vi.spyOn(store, "networksOf").mockReturnValue([]);
    render(
      <VmHardwareSection
        store={store}
        ipc={{ invoke, listen: () => () => undefined }}
        hostId="a"
        vm={vm}
        onTask={vi.fn()}
      />,
    );
    await screen.findByText("Mémoire : 2048 Mio");
    fireEvent.click(screen.getAllByText("Retirer")[1]!);
    fireEvent.click(screen.getAllByText("Retirer")[0]!);
    const [nic, disk] = [confirmOpen.mock.calls[0]![0], confirmOpen.mock.calls[1]![0]] as { ok: () => void }[];
    await act(async () => void nic.ok());
    await act(async () => void disk.ok());
    expect(invoke.mock.calls.filter((c) => c[0] === IPC.vmReconfigure).length).toBe(1);
    await act(async () => release("task-1"));
  });
});
