// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { FwProvider, useFwLoad } from "./fw-access";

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
