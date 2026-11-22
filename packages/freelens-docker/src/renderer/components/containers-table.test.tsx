// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContainersTable } from "./containers-table";

import type { ContainerSummary } from "../../common/types";

const running: ContainerSummary = {
  id: "a1",
  name: "web",
  image: "nginx",
  state: "running",
  status: "Up 2 hours",
  ports: [],
};
const exited: ContainerSummary = { ...running, id: "b2", name: "job", state: "exited", status: "Exited (0)" };

/** What Freelens' Drawer does: a window click outside it closes it, unless prevented or stopped. */
function drawerOutsideClick() {
  const closes = vi.fn();
  const listener = (e: MouseEvent) => {
    if (!e.defaultPrevented) closes();
  };
  window.addEventListener("click", listener);
  return { closes, dispose: () => window.removeEventListener("click", listener) };
}

function setup() {
  const props = {
    onOpenDetail: vi.fn(),
    onAction: vi.fn(),
    onExec: vi.fn(),
    onLogs: vi.fn(),
  };
  render(<ContainersTable containers={[running, exited]} busy={new Set()} {...props} />);
  return props;
}

describe("ContainersTable", () => {
  let drawer: ReturnType<typeof drawerOutsideClick> | undefined;
  afterEach(() => drawer?.dispose());

  it("one click on a row opens the detail, and the drawer does not take it for an outside click", () => {
    drawer = drawerOutsideClick();
    const props = setup();
    fireEvent.click(screen.getByText("web"));
    expect(props.onOpenDetail).toHaveBeenCalledTimes(1);
    expect(props.onOpenDetail).toHaveBeenCalledWith(running);
    expect(drawer.closes).not.toHaveBeenCalled();
  });

  it("action icons run their action without opening the detail", () => {
    const props = setup();
    fireEvent.click(screen.getAllByLabelText("Stop")[0]!);
    fireEvent.click(screen.getAllByLabelText("Exec")[0]!);
    fireEvent.click(screen.getByLabelText("Start"));
    expect(props.onAction).toHaveBeenCalledWith(running, "stop");
    expect(props.onAction).toHaveBeenCalledWith(exited, "start");
    expect(props.onExec).toHaveBeenCalledWith(running);
    expect(props.onOpenDetail).not.toHaveBeenCalled();
  });

  it("every row, running or stopped, has a Logs icon opening its logs", () => {
    const props = setup();
    const logs = screen.getAllByLabelText("Logs");
    expect(logs).toHaveLength(2);
    expect(logs.map((i) => i.textContent)).toEqual(["subject", "subject"]);
    fireEvent.click(logs[1]!);
    expect(props.onLogs).toHaveBeenCalledWith(exited);
    expect(props.onOpenDetail).not.toHaveBeenCalled();
  });
});
