import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";

import type { KeyboardEvent, ReactNode } from "react";

const { Icon } = Renderer.Component;

export const SECTIONS_KEY = "freelens-vsphere.sections";

function readAll(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(SECTIONS_KEY);
    if (raw === null) return {};
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function readOpen(id: string, def: boolean): boolean {
  const v = readAll()[id];
  return typeof v === "boolean" ? v : def;
}

function writeOpen(id: string, open: boolean): void {
  try {
    window.localStorage.setItem(SECTIONS_KEY, JSON.stringify({ ...readAll(), [id]: open }));
  } catch {
    // Storage unavailable: the state lives for this mount only.
  }
}

/** A titled section whose children are mounted only while it is open; the state is remembered per id. */
export function CollapsibleSection({
  id,
  title,
  defaultOpen = false,
  children,
}: {
  id: string;
  title: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => readOpen(id, defaultOpen));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    writeOpen(id, next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
  };
  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={onKeyDown}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          cursor: "pointer",
          userSelect: "none",
          margin: "16px 0 8px",
          padding: "6px 0",
          fontWeight: 500,
          textTransform: "uppercase",
          fontSize: 12,
          letterSpacing: 0.5,
          color: "var(--textColorAccent)",
          borderBottom: "1px solid var(--borderFaintColor)",
        }}
      >
        <Icon material={open ? "expand_more" : "chevron_right"} />
        <span>{title}</span>
      </div>
      {open && children}
    </div>
  );
}
