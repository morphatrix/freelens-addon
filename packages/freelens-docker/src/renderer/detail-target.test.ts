import { describe, expect, it } from "vitest";
import { openDetail, openLogs } from "./detail-target";

import type { ContainerSummary } from "../common/types";

const c = (id: string): ContainerSummary => ({ id, name: id, image: "img", state: "running", status: "Up", ports: [] });

describe("detail target", () => {
  it("a row click opens the container on its default tab", () => {
    expect(openDetail(null, "h", c("a"))).toEqual({ hostId: "h", container: c("a"), nonce: 0 });
  });

  it("a row click on the container already open keeps the drawer as it is", () => {
    const open = openLogs(null, "h", c("a"));
    expect(openDetail(open, "h", c("a"))).toBe(open);
    const other = openDetail(open, "h", c("b"));
    expect(other.container.id).toBe("b");
    expect(other.tab).toBeUndefined();
    expect(openDetail(open, "h2", c("a")).hostId).toBe("h2");
  });

  it("the Logs icon asks for the Logs tab each time, even on the open container", () => {
    const first = openLogs(null, "h", c("a"));
    expect(first.tab).toBe("logs");
    const again = openLogs(first, "h", c("a"));
    expect(again.tab).toBe("logs");
    expect(again.nonce).not.toBe(first.nonce);
    expect(again.container.id).toBe("a");
  });
});
