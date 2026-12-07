// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({ label, disabled, onClick }: { label?: string; disabled?: boolean; onClick?: () => void }) => (
        <button type="button" disabled={disabled} onClick={onClick}>
          {label}
        </button>
      ),
      Notifications: { error: vi.fn(), ok: vi.fn() },
    },
  },
}));

import { IPC } from "../../common/types";
import { resetTransfers, startTransferListener } from "../transfers-store";
import { percentOf, TransfersPanel } from "./transfers-panel";

afterEach(() => {
  cleanup();
  resetTransfers();
});

function setup() {
  const listeners: ((ev: unknown, t: unknown) => void)[] = [];
  const invoke = vi.fn(async () => undefined);
  const ipc = {
    invoke,
    listen: (_c: string, l: (ev: unknown, t: unknown) => void) => {
      listeners.push(l);
      return () => {
        listeners.splice(listeners.indexOf(l), 1);
      };
    },
  };
  const stop = startTransferListener(ipc);
  const r = render(<TransfersPanel ipc={ipc} />);
  const emit = (ev: unknown) => act(() => listeners[0]?.({}, ev));
  return { invoke, listeners, emit, r, stop };
}

describe("TransfersPanel", () => {
  it("draws nothing until a transfer is reported, then shows progress and cancels", () => {
    const { invoke, emit, r } = setup();
    expect(r.container.textContent).toBe("");
    emit({ id: "t1", name: "a.iso", done: 512, total: 1024, state: "running" });
    expect(screen.getByTestId("transfer-t1").textContent).toContain("a.iso");
    expect(screen.getByTestId("transfer-t1").textContent).toContain("En cours 50 %");
    fireEvent.click(screen.getByText("Annuler"));
    expect(invoke).toHaveBeenCalledWith(IPC.transferCancel, "t1");
  });

  it("shows the end state and the error, without a cancel button, and clears the finished ones", () => {
    const { emit } = setup();
    emit({ id: "t1", name: "a.iso", done: 10, total: 100, state: "error", error: "session expiree ou droit manquant" });
    expect(screen.getByTestId("transfer-t1").textContent).toContain("Session expirée ou droit manquant.");
    expect(screen.queryByText("Annuler")).toBeNull();
    emit({ id: "t2", name: "b.iso", done: 5, total: 0, state: "running" });
    fireEvent.click(screen.getByText("Effacer les terminés"));
    expect(screen.queryByTestId("transfer-t1")).toBeNull();
    expect(screen.getByTestId("transfer-t2")).toBeTruthy();
  });

  it("keeps the list when the panel is unmounted, and shows an end reported meanwhile", () => {
    const { ipc, emit, r } = (() => {
      const x = setup();
      return { ...x, ipc: x.r };
    })();
    emit({ id: "t1", name: "a.iso", done: 1, total: 2, state: "running" });
    ipc.unmount();
    emit({ id: "t1", name: "a.iso", done: 1, total: 2, state: "error", error: "erreur HTTP 500" });
    expect(r.container.textContent).toBe("");
    const again = render(<TransfersPanel ipc={{ invoke: vi.fn(), listen: () => () => undefined }} />);
    expect(again.getByTestId("transfer-t1").textContent).toContain("Erreur");
  });

  it("the single listener is removed by its disposer", () => {
    const { listeners, stop } = setup();
    expect(listeners).toHaveLength(1);
    stop();
    expect(listeners).toHaveLength(0);
  });

  it("percentOf is undefined without a total", () => {
    expect(percentOf({ done: 5, total: 0 })).toBeUndefined();
    expect(percentOf({ done: 2000, total: 1000 })).toBe(100);
  });
});
