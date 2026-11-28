// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STALE_MESSAGE } from "../../config-edit";

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Checkbox: () => <span />,
      ConfirmDialog: { open: vi.fn() },
      Notifications: { error: vi.fn() },
      Spinner: () => <span />,
      Dialog: () => <span />,
      Wizard: () => <span />,
      WizardStep: () => <span />,
    },
  },
}));

import { confirmDeleteIn, FwProvider, useFwLoad, useFwWrite } from "./fw-access";

afterEach(cleanup);

describe("FwProvider", () => {
  it("reloads every view of the scope when one of them writes", async () => {
    const a = vi.fn(async () => "a");
    const b = vi.fn(async () => "b");
    let bump: () => void = () => undefined;
    function ViewA() {
      const { reload } = useFwLoad(a, []);
      bump = reload;
      return <span>view a</span>;
    }
    function ViewB() {
      useFwLoad(b, []);
      return <span>view b</span>;
    }
    render(
      <FwProvider>
        <ViewA />
        <ViewB />
      </FwProvider>,
    );
    await waitFor(() => expect(screen.getByText("view a")).toBeTruthy());
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    act(() => bump());
    await waitFor(() => expect(b).toHaveBeenCalledTimes(2));
    expect(a).toHaveBeenCalledTimes(2);
  });
});

describe("stale digest recovery", () => {
  it("reloads the views and reports the stale message, keeping other errors as they are", async () => {
    const a = vi.fn(async () => "a");
    let write: <T>(run: () => Promise<T>) => Promise<T> = async (r) => r();
    function View() {
      useFwLoad(a, []);
      write = useFwWrite();
      return <span>view</span>;
    }
    render(
      <FwProvider>
        <View />
      </FwProvider>,
    );
    await waitFor(() => expect(a).toHaveBeenCalledTimes(1));
    await expect(
      write(async () => {
        throw new Error("detected modified configuration - file changed by other user!");
      }),
    ).rejects.toThrow(STALE_MESSAGE);
    await waitFor(() => expect(a).toHaveBeenCalledTimes(2));
    await expect(
      write(async () => {
        throw new Error("timeout");
      }),
    ).rejects.toThrow("timeout");
    expect(a).toHaveBeenCalledTimes(2);
  });

  it("confirmDeleteIn reloads through done on a stale digest", async () => {
    const { Renderer } = await import("@freelensapp/extensions");
    const open = Renderer.Component.ConfirmDialog.open as ReturnType<typeof vi.fn>;
    const done = vi.fn();
    confirmDeleteIn(
      { ipc: { invoke: vi.fn() } as never, hostId: "h" },
      { kind: "cluster" },
      false,
      "Supprimer ?",
      async () => {
        throw new Error("digest mismatch");
      },
      done,
    );
    const params = open.mock.calls.at(-1)?.[0] as { ok: () => Promise<void> };
    await params.ok();
    expect(done).toHaveBeenCalledTimes(1);
    expect(Renderer.Component.Notifications.error).toHaveBeenCalledWith(STALE_MESSAGE);
  });
});
