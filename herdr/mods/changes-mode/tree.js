// The layout tree helpers the switch uses. No herdr or gpui imports, so node can test them
// (tests/ at the repository root).

/** The node with `id` in a layout tree, searching `children` and `floating`, or null. */
export function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of [...(node.children ?? []), ...(node.floating ?? [])]) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

/** The first clone name not in `taken`: <name>-copy, then <name>-copy-2, ... */
export function cloneName(name, taken) {
  const names = new Set(taken);
  if (!names.has(`${name}-copy`)) return `${name}-copy`;
  for (let i = 2; ; i++) if (!names.has(`${name}-copy-${i}`)) return `${name}-copy-${i}`;
}
