// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Icon: () => <span />,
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
});
