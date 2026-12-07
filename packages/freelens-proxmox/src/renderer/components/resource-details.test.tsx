// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => {
  const box = ({ children }: { children?: unknown }) => <div>{children as never}</div>;
  const btn = ({ label }: { label?: string }) => <button type="button">{label}</button>;
  return {
    Renderer: {
      Component: {
        Button: btn,
        Drawer: ({ open, children }: { open: boolean; children?: unknown }) =>
          open ? <div>{children as never}</div> : null,
        DrawerItem: box,
        Notifications: { error: vi.fn() },
        Icon: () => <span />,
        Checkbox: box,
        Input: box,
        Spinner: () => <span />,
        Dialog: box,
        Select: box,
        Wizard: box,
        WizardStep: box,
        ConfirmDialog: { open: vi.fn() },
      },
    },
  };
});

import { SECTIONS_KEY } from "./collapsible-section";
import { ResourceDetails } from "./resource-details";

import type { PveResource } from "../../common/types";

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const openSections = (...ids: string[]) =>
  window.localStorage.setItem(SECTIONS_KEY, JSON.stringify(Object.fromEntries(ids.map((id) => [id, true]))));

const vm: PveResource = { id: "qemu/101", type: "qemu", node: "pve", name: "web", status: "running", vmid: 101 };

describe("ResourceDetails", () => {
  it("renders one Snapshots and one Sauvegardes section, also after updates", () => {
    const ipc = {
      invoke: vi.fn(async (ch: string) =>
        ch === "guest:config" ? { digest: "a".repeat(40), entries: [] } : ch === "fw:options" ? { options: {} } : [],
      ),
      listen: vi.fn(() => () => undefined),
    };
    const props = {
      ipc,
      hostId: "h1",
      resources: [vm],
      tasks: [],
      onAction: async () => "",
      onTask: () => undefined,
      onShell: () => undefined,
      onConsole: () => undefined,
      onClose: () => undefined,
    };
    const view = render(<ResourceDetails resource={vm} {...props} />);
    for (let i = 0; i < 4; i++) view.rerender(<ResourceDetails resource={{ ...vm, cpu: i }} {...props} />);
    expect(screen.getAllByText("Snapshots")).toHaveLength(1);
    expect(screen.getAllByText("Sauvegardes")).toHaveLength(1);
  });

  it("shows the Pare-feu section for a guest, not for a template", async () => {
    const ipc = {
      invoke: vi.fn(async (ch: string) =>
        ch === "fw:options" ? { options: {} } : ch === "guest:config" ? { digest: "a".repeat(40), entries: [] } : [],
      ),
      listen: vi.fn(() => () => undefined),
    };
    const base = {
      ipc,
      hostId: "h1",
      resources: [vm],
      tasks: [],
      onAction: async () => "",
      onTask: () => undefined,
      onShell: () => undefined,
      onConsole: () => undefined,
      onClose: () => undefined,
    };
    const view = render(<ResourceDetails resource={vm} {...base} />);
    expect(screen.getAllByText("Pare-feu")).toHaveLength(1);
    view.rerender(<ResourceDetails resource={{ ...vm, template: true }} {...base} />);
    expect(screen.queryAllByText("Pare-feu")).toHaveLength(0);
  });

  const props = (ipc: unknown) => ({
    ipc: ipc as never,
    hostId: "h1",
    resources: [vm],
    tasks: [],
    onAction: async () => "",
    onTask: () => undefined,
    onShell: () => undefined,
    onConsole: () => undefined,
    onClose: () => undefined,
  });
  const config = {
    digest: "a".repeat(40),
    entries: [
      { key: "cores", value: "2", pending: "4", delete: false },
      { key: "memory", value: "2048", delete: false },
    ],
  };
  const ipcWith = () => ({
    invoke: vi.fn(async (ch: string) =>
      ch === "guest:config" ? config : ch === "node:caps" ? null : ch === "fw:options" ? { options: {} } : [],
    ),
    listen: vi.fn(() => () => undefined),
  });

  it("renders one Matériel and one Options section, also after updates", async () => {
    openSections("hardware", "options");
    const p = props(ipcWith());
    const view = render(<ResourceDetails resource={vm} {...p} />);
    for (let i = 0; i < 4; i++) view.rerender(<ResourceDetails resource={{ ...vm, cpu: i }} {...p} />);
    expect(await screen.findAllByText("Matériel")).toHaveLength(1);
    expect(screen.getAllByText("Options")).toHaveLength(1);
    expect(screen.getAllByText(/redémarrage requis/).length).toBeGreaterThan(0);
  });

  it("shows no edit button for a template", async () => {
    openSections("hardware", "options");
    render(<ResourceDetails resource={{ ...vm, status: "stopped", template: true }} {...props(ipcWith())} />);
    expect(await screen.findByText("Matériel")).toBeTruthy();
    expect(screen.queryAllByText("Modifier")).toHaveLength(0);
    expect(screen.queryByText("+ Ajouter un disque")).toBeNull();
  });

  it("offers edit buttons for a VM", async () => {
    openSections("hardware", "options");
    render(<ResourceDetails resource={vm} {...props(ipcWith())} />);
    await screen.findByText("Matériel");
    expect(screen.getAllByText("Modifier").length).toBeGreaterThan(0);
    expect(screen.getByText("+ Ajouter un disque")).toBeTruthy();
  });
});
