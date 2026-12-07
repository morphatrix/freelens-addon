// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

import { IPC, NET_PRIVILEGE } from "../../common/types";
import { HostNetworkSection, NetworkInfoSection, vlanLabel } from "./host-network";

import type { DvsInfo, HostNetwork, VsObject } from "../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const NET: HostNetwork = {
  vswitches: [{ name: "vSwitch0", mtu: 1500, pnics: ["vmnic0"], portgroups: ["VM Network", "Management Network"] }],
  portgroups: [
    { name: "VM Network", vswitch: "vSwitch0", vlanId: 0, usedBy: [] },
    { name: "Management Network", vswitch: "vSwitch0", vlanId: 4095, usedBy: ["vmk0"] },
  ],
  pnics: [{ device: "vmnic0", mac: "bc:24:11:ca:09:12", speedMb: 1000 }],
  vmknics: [{ device: "vmk0", portgroup: "Management Network", ip: "10.0.0.49", mac: "bc:24:11:ca:09:12" }],
};
const host: VsObject = { id: "host-9", kind: "host", name: "esx1" };

function setup(missing?: string) {
  const invoke = vi.fn(async (ch: string, ..._a: unknown[]) => (ch === IPC.hostNetwork ? NET : undefined));
  const ipc = { invoke, listen: () => () => undefined };
  const store = {
    selectedHostId: "h",
    missingPrivilegeId: (_id: string, p: string) => (missing === p ? p : undefined),
  };
  render(<HostNetworkSection store={store as never} ipc={ipc} hostId="h" host={host} />);
  return { invoke };
}

describe("vlanLabel", () => {
  it("labels the trunk", () => {
    expect(vlanLabel(4095)).toContain("trunk");
    expect(vlanLabel(0)).toBe("0 (aucun)");
    expect(vlanLabel(12)).toBe("12");
  });
});

describe("HostNetworkSection", () => {
  it("shows switches, port groups with users, NICs and VMkernel", async () => {
    setup();
    await screen.findByTestId("pg-VM Network");
    expect(screen.getByTestId("pg-Management Network").textContent).toContain("vmk0");
    expect(screen.getByTestId("pg-Management Network").textContent).toContain("trunk");
    expect(screen.getByTestId("vsw-vSwitch0").textContent).toContain("vmnic0");
    expect(screen.getByTestId("pnic-vmnic0").textContent).toContain("1 Gbit/s");
    expect(screen.getByTestId("vmk-vmk0").textContent).toContain("10.0.0.49");
  });

  it("greys the actions without Host.Config.Network, with the tooltip", async () => {
    setup(NET_PRIVILEGE);
    await screen.findByTestId("pg-VM Network");
    const add = screen.getByText("Ajouter") as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.title).toBe(`droit manquant : ${NET_PRIVILEGE}`);
  });

  it("adds a port group, refusing a duplicate name and a bad VLAN", async () => {
    const { invoke } = setup();
    await screen.findByTestId("pg-VM Network");
    fireEvent.click(screen.getByText("Ajouter"));
    const form = screen.getByRole("form", { name: "Ajouter un groupe de ports" });
    const [name, vlan] = Array.from(form.querySelectorAll("input"));
    fireEvent.change(name as HTMLInputElement, { target: { value: "VM Network" } });
    expect((screen.getAllByText("Ajouter").at(-1) as HTMLButtonElement).disabled).toBe(true);
    screen.getByText("Un groupe de ports porte déjà ce nom");
    fireEvent.change(name as HTMLInputElement, { target: { value: "Prod" } });
    fireEvent.change(vlan as HTMLInputElement, { target: { value: "4096" } });
    expect((screen.getAllByText("Ajouter").at(-1) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(vlan as HTMLInputElement, { target: { value: "4095" } });
    fireEvent.submit(form);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.portgroupAdd, "h", "host-9", "Prod", "vSwitch0", 4095));
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
  });

  it("locks the name of a used group when editing", async () => {
    const { invoke } = setup();
    await screen.findByTestId("pg-VM Network");
    fireEvent.click(screen.getAllByText("Modifier")[1] as HTMLElement);
    const form = screen.getByRole("form", { name: "Modifier le groupe de ports" });
    const [name, vlan] = Array.from(form.querySelectorAll("input"));
    expect((name as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(vlan as HTMLInputElement, { target: { value: "30" } });
    fireEvent.submit(form);
    expect(invoke.mock.calls.some((c) => c[0] === IPC.portgroupUpdate)).toBe(false);
    const opts = confirmOpen.mock.calls[0]?.[0] as {
      message: { props: { children: string } };
      ok: () => Promise<void>;
    };
    expect(opts.message.props.children).toContain("vmk0");
    expect(opts.message.props.children).toContain("l’hôte peut perdre la connexion au vCenter");
    expect(opts.message.props.children).toContain("ATTENTION");
    await opts.ok();
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        IPC.portgroupUpdate,
        "h",
        "host-9",
        "Management Network",
        "Management Network",
        30,
        true,
      ),
    );
  });

  it("asks nothing when only the name field is untouched and the VLAN is the same", async () => {
    const { invoke } = setup();
    await screen.findByTestId("pg-VM Network");
    fireEvent.click(screen.getAllByText("Modifier")[0] as HTMLElement);
    fireEvent.submit(screen.getByRole("form", { name: "Modifier le groupe de ports" }));
    expect(confirmOpen).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.portgroupUpdate, "h", "host-9", "VM Network", "VM Network", 0, false),
    );
  });

  it("rejects names with leading or trailing spaces", async () => {
    setup();
    await screen.findByTestId("pg-VM Network");
    fireEvent.click(screen.getByText("Ajouter"));
    const form = screen.getByRole("form", { name: "Ajouter un groupe de ports" });
    fireEvent.change(form.querySelector("input") as HTMLInputElement, { target: { value: " x" } });
    screen.getByText(/nom de groupe de ports invalide/);
    expect((screen.getAllByText("Ajouter").at(-1) as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables the removal of a used group and removes an unused one after confirmation", async () => {
    const { invoke } = setup();
    await screen.findByTestId("pg-VM Network");
    const removes = screen.getAllByText("Supprimer") as HTMLButtonElement[];
    expect(removes[1]?.disabled).toBe(true);
    expect(removes[1]?.title).toContain("vmk0");
    fireEvent.click(removes[0] as HTMLElement);
    expect(invoke).not.toHaveBeenCalledWith(
      IPC.portgroupRemove,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> };
    await opts.ok();
    expect(invoke).toHaveBeenCalledWith(IPC.portgroupRemove, "h", "host-9", "VM Network");
  });

  it("shows a main error and reloads", async () => {
    const { invoke } = setup();
    await screen.findByTestId("pg-VM Network");
    invoke.mockImplementation(async (ch: string) => {
      if (ch === IPC.portgroupRemove) throw new Error("suppression refusee, groupe utilise par : VM web01");
      return NET;
    });
    fireEvent.click(screen.getAllByText("Supprimer")[0] as HTMLElement);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyError).toHaveBeenCalledWith(expect.stringContaining("groupe utilise par")));
  });
});

describe("NetworkInfoSection", () => {
  it("shows VLAN, switch and VMs of a distributed portgroup", async () => {
    const info: DvsInfo = { distributed: true, vlan: "42", switchName: "dvSwitch", maxMtu: 9000, vms: ["a", "b"] };
    const invoke = vi.fn(async () => info);
    render(
      <NetworkInfoSection
        ipc={{ invoke, listen: () => () => undefined }}
        hostId="h"
        net={{ id: "dvportgroup-20", kind: "network", name: "pg" }}
      />,
    );
    await screen.findByText("VLAN : 42");
    expect(invoke).toHaveBeenCalledWith(IPC.dvsInfo, "h", "dvportgroup-20");
    screen.getByText("Commutateur : dvSwitch (MTU max 9000)");
    screen.getByText("VM connectées (2) : a, b");
  });
});
