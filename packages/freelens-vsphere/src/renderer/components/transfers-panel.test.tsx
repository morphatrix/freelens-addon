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
import { percentOf, TransfersPanel, transferLabels } from "./transfers-panel";

afterEach(() => {
  cleanup();
  transferLabels.clear();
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
  const r = render(<TransfersPanel ipc={ipc} />);
  const emit = (ev: unknown) => act(() => listeners[0]?.({}, ev));
  return { invoke, listeners, emit, r };
}

describe("TransfersPanel", () => {
  it("draws nothing until a transfer is reported, then shows progress and cancels", () => {
    const { invoke, emit, r } = setup();
    expect(r.container.textContent).toBe("");
    transferLabels.set("t1", "Téléchargement de a.iso");
    emit({ id: "t1", done: 512, total: 1024, state: "running" });
    expect(screen.getByTestId("transfer-t1").textContent).toContain("Téléchargement de a.iso");
    expect(screen.getByTestId("transfer-t1").textContent).toContain("En cours 50 %");
    fireEvent.click(screen.getByText("Annuler"));
    expect(invoke).toHaveBeenCalledWith(IPC.transferCancel, "t1");
  });

  it("shows the end state and the error, without a cancel button, and clears the finished ones", () => {
    const { emit } = setup();
    emit({ id: "t1", done: 10, total: 100, state: "error", error: "session expiree ou droit manquant" });
    expect(screen.getByTestId("transfer-t1").textContent).toContain("Session expirée ou droit manquant.");
    expect(screen.queryByText("Annuler")).toBeNull();
    emit({ id: "t2", done: 5, total: 0, state: "running" });
    fireEvent.click(screen.getByText("Effacer les terminés"));
    expect(screen.queryByTestId("transfer-t1")).toBeNull();
    expect(screen.getByTestId("transfer-t2")).toBeTruthy();
  });

  it("removes its listener on unmount", () => {
    const { listeners, r } = setup();
    expect(listeners).toHaveLength(1);
    r.unmount();
    expect(listeners).toHaveLength(0);
  });

  it("percentOf is undefined without a total", () => {
    expect(percentOf({ done: 5, total: 0 })).toBeUndefined();
    expect(percentOf({ done: 2000, total: 1000 })).toBe(100);
  });
});
