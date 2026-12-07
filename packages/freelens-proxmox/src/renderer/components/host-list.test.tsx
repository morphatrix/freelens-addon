// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Icon: ({ material, tooltip, style }: { material?: string; tooltip?: string; style?: object }) => (
        <span data-material={material} title={tooltip} style={style} />
      ),
      Menu: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
      MenuItem: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
      ConfirmDialog: { open: vi.fn() },
      Notifications: { error: vi.fn() },
    },
  },
}));

import { HostList } from "./host-list";

import type { ProxmoxStore } from "../store";

afterEach(cleanup);

describe("HostList", () => {
  it("draws no border of its own: the separator belongs to the column wrapper", () => {
    const store = { hosts: [], states: new Map(), selectedHostId: undefined } as unknown as ProxmoxStore;
    const { container } = render(<HostList store={store} onAdd={() => {}} onEdit={() => {}} />);
    expect((container.firstElementChild as HTMLElement).style.borderRight).toBe("");
  });

  const hostStore = (state: object) =>
    ({
      hosts: [{ id: "a", name: "jarvis" }],
      states: new Map([["a", { hostId: "a", ...state }]]),
      selectedHostId: undefined,
    }) as unknown as ProxmoxStore;

  it("shows the active fallback node", () => {
    render(<HostList store={hostStore({ status: "up", via: "pve2" })} onAdd={() => {}} onEdit={() => {}} />);
    expect(screen.getByText("· via pve2")).toBeTruthy();
  });

  it("shows nothing when the entered node is active", () => {
    render(<HostList store={hostStore({ status: "up" })} onAdd={() => {}} onEdit={() => {}} />);
    expect(screen.queryByText(/via/)).toBeNull();
  });

  const statusIcon = (container: HTMLElement) => container.querySelector('[data-material="circle"]') as HTMLElement;

  it("shows a certificate warning in the status tooltip with the warning color", () => {
    const { container } = render(
      <HostList
        store={hostStore({ status: "up", via: "pve3", warning: "pve2 : certificat change" })}
        onAdd={() => {}}
        onEdit={() => {}}
      />,
    );
    const icon = statusIcon(container);
    expect(icon.title).toBe("pve2 : certificat change");
    expect(icon.style.color).toBe("var(--colorWarning)");
  });

  it("keeps the success color and status tooltip without a warning", () => {
    const { container } = render(<HostList store={hostStore({ status: "up" })} onAdd={() => {}} onEdit={() => {}} />);
    const icon = statusIcon(container);
    expect(icon.title).toBe("up");
    expect(icon.style.color).toBe("var(--colorSuccess)");
  });

  it("a down host keeps its error and color even with a stale warning", () => {
    const { container } = render(
      <HostList
        store={hostStore({ status: "down", error: "connect ECONNREFUSED", warning: "pve2 : certificat change" })}
        onAdd={() => {}}
        onEdit={() => {}}
      />,
    );
    const icon = statusIcon(container);
    expect(icon.title).toBe("connect ECONNREFUSED");
    expect(icon.style.color).toBe("var(--colorError)");
  });
});
