import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";

import type { TreeNode } from "../../common/types";

const { Icon } = Renderer.Component;

export const KIND_ICON: Record<TreeNode["kind"], string> = {
  datacenter: "domain",
  folder: "folder",
  cluster: "hub",
  computeResource: "dns",
  host: "dns",
  resourcePool: "pie_chart",
  vapp: "apps",
  vm: "computer",
  datastore: "storage",
  network: "lan",
  storageGroup: "storage",
  networkGroup: "lan",
};

export interface InventoryTreeProps {
  tree: TreeNode[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}

/** Opened at first: datacenters and clusters, so that hosts show without a click. */
const OPEN_KINDS = new Set<TreeNode["kind"]>(["datacenter", "folder", "cluster", "computeResource"]);

interface ItemProps {
  node: TreeNode;
  depth: number;
  selectedId: string | null;
  toggled: Set<string>;
  onToggle: (id: string) => void;
  onSelect: (id: string | null) => void;
}

function Item({ node, depth, selectedId, toggled, onToggle, onSelect }: ItemProps) {
  const hasChildren = node.children.length > 0;
  // The default (open for containers) flips when the user toggles the node.
  const open = hasChildren && OPEN_KINDS.has(node.kind) !== toggled.has(node.id);
  const selected = node.id === selectedId;
  return (
    <>
      <div
        onClick={() => onSelect(selected ? null : node.id)}
        title={node.name}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: `2px calc(var(--padding) * 2) 2px calc(var(--padding) * 2 + ${depth * 14}px)`,
          cursor: "pointer",
          background: selected ? "var(--blue)" : undefined,
          color: selected ? "var(--textColorAccent)" : undefined,
        }}
      >
        <span
          style={{ width: 16, display: "inline-flex", flexShrink: 0 }}
          onClick={(e) => {
            if (!hasChildren) return;
            e.stopPropagation();
            onToggle(node.id);
          }}
        >
          {hasChildren && <Icon material={open ? "expand_more" : "chevron_right"} size={16} />}
        </span>
        <Icon material={KIND_ICON[node.kind] ?? "label"} size={14} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.name}</span>
      </div>
      {open &&
        node.children.map((c) => (
          <Item
            key={c.id}
            node={c}
            depth={depth + 1}
            selectedId={selectedId}
            toggled={toggled}
            onToggle={onToggle}
            onSelect={onSelect}
          />
        ))}
    </>
  );
}

/** The Hôtes et clusters tree; a click selects a subtree, a second click on it clears the selection. */
export const InventoryTree = observer(({ tree, selectedId, onSelect }: InventoryTreeProps) => {
  const [toggled, setToggled] = useState<Set<string>>(() => new Set());
  const onToggle = (id: string) =>
    setToggled((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <div style={{ paddingBottom: "var(--padding)" }}>
      <div style={{ display: "flex", alignItems: "center", padding: "var(--padding) calc(var(--padding) * 2)" }}>
        <h5 style={{ flex: 1, margin: 0 }}>Hôtes et clusters</h5>
        {selectedId !== null && (
          <Icon material="filter_alt_off" interactive tooltip="Tout afficher" onClick={() => onSelect(null)} />
        )}
      </div>
      {tree.map((n) => (
        <Item
          key={n.id}
          node={n}
          depth={0}
          selectedId={selectedId}
          toggled={toggled}
          onToggle={onToggle}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
});
