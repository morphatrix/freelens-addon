// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { ResourceDetails } from "./resource-details";

import type { PveResource } from "../../common/types";

afterEach(cleanup);

const vm: PveResource = { id: "qemu/101", type: "qemu", node: "pve", name: "web", status: "running", vmid: 101 };

describe("ResourceDetails", () => {
  it("renders one Snapshots and one Sauvegardes section, also after updates", () => {
    const ipc = { invoke: vi.fn(async () => []), listen: vi.fn(() => () => undefined) };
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
});
