// Bounded per-tab Accessibility Tree index for incremental dirty-subtree updates (#19).
// Keyed by document epoch; coalesces dirty roots and falls back to full capture on broad churn.

export type IndexedAXNode = {
  nodeId: string;
  backendDOMNodeId?: number;
  parentId?: string;
  childIds?: string[];
  role?: string;
  name?: string;
  value?: string;
  ignored?: boolean;
};

export type SnapshotIndexStats = {
  epoch: number;
  nodeCount: number;
  dirtyCount: number;
  fullDirty: boolean;
  fullCaptures: number;
  incrementalPatches: number;
};

export class SnapshotIndex {
  private epoch = -1;
  private nodes = new Map<string, IndexedAXNode>();
  private parentById = new Map<string, string>();
  private backendToNodeId = new Map<number, string>();
  private dirtyRoots = new Set<string>();
  private fullDirty = true;
  private fullCaptures = 0;
  private incrementalPatches = 0;
  private readonly maxNodes: number;
  private readonly maxDirtyRoots: number;

  constructor(opts: { maxNodes?: number; maxDirtyRoots?: number } = {}) {
    this.maxNodes = Math.max(1, Math.floor(opts.maxNodes ?? 50_000));
    this.maxDirtyRoots = Math.max(1, Math.floor(opts.maxDirtyRoots ?? 64));
  }

  /** Clear all state on navigation, OOPIF detach, or epoch change. */
  reset(epoch: number): void {
    this.epoch = epoch;
    this.nodes.clear();
    this.parentById.clear();
    this.backendToNodeId.clear();
    this.dirtyRoots.clear();
    this.fullDirty = true;
  }

  /** Ingest a full AX snapshot and establish a clean baseline for this epoch. */
  ingestFull(epoch: number, nodes: IndexedAXNode[]): boolean {
    this.reset(epoch);
    if (nodes.length > this.maxNodes) {
      // Exceeds memory bound: remain fullDirty so callers stay on full capture.
      return false;
    }
    for (const n of nodes) {
      this.nodes.set(n.nodeId, n);
      if (n.backendDOMNodeId !== undefined) this.backendToNodeId.set(n.backendDOMNodeId, n.nodeId);
      if (n.parentId) this.parentById.set(n.nodeId, n.parentId);
      if (n.childIds) {
        for (const cid of n.childIds) this.parentById.set(cid, n.nodeId);
      }
    }
    this.fullDirty = false;
    this.fullCaptures++;
    return true;
  }

  /** Mark a node (by AX nodeId or backendDOMNodeId) dirty; escalates to fullDirty on broad churn. */
  markDirty(idOrBackend: string | number): void {
    if (this.fullDirty) return;
    const nodeId = typeof idOrBackend === "number" ? this.backendToNodeId.get(idOrBackend) : idOrBackend;
    if (!nodeId || !this.nodes.has(nodeId)) {
      this.fullDirty = true;
      this.dirtyRoots.clear();
      return;
    }
    this.dirtyRoots.add(nodeId);
    if (this.dirtyRoots.size > this.maxDirtyRoots || (this.nodes.size >= 32 && this.dirtyRoots.size > this.nodes.size * 0.2)) {
      this.fullDirty = true;
      this.dirtyRoots.clear();
    }
  }

  /** Coalesce dirty roots by dropping any dirty node that already has a dirty ancestor (cycle-safe). */
  coalescedDirtyRoots(): string[] {
    if (this.fullDirty) return [];
    const out: string[] = [];
    for (const id of this.dirtyRoots) {
      const seen = new Set<string>([id]);
      let cur = this.parentById.get(id);
      let covered = false;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (this.dirtyRoots.has(cur)) { covered = true; break; }
        cur = this.parentById.get(cur);
      }
      if (!covered) out.push(id);
    }
    return out;
  }

  /** Collect all nodeIds reachable from rootId iteratively (cycle-safe). */
  private collectSubtreeIds(rootId: string): Set<string> {
    const ids = new Set<string>();
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop()!;
      if (ids.has(id)) continue;
      ids.add(id);
      const node = this.nodes.get(id);
      if (node?.childIds) {
        for (const cid of node.childIds) {
          if (!ids.has(cid)) stack.push(cid);
        }
      }
    }
    return ids;
  }

  /** Patch a single dirty subtree in place; validates replacement shape, net capacity, and clears obsolete mappings. */
  patchSubtree(epoch: number, rootId: string, updatedNodes: IndexedAXNode[]): boolean {
    if (this.fullDirty || epoch !== this.epoch || !this.nodes.has(rootId)) return false;
    // Validate replacement contains the root itself; otherwise escalate to full rebuild without mutating.
    if (!updatedNodes.some((n) => n.nodeId === rootId)) {
      this.fullDirty = true;
      this.dirtyRoots.clear();
      return false;
    }

    const oldIds = this.collectSubtreeIds(rootId);
    // Compute net node count after replacing oldIds with updatedNodes.
    const uniqueNew = new Set<string>();
    for (const n of updatedNodes) uniqueNew.add(n.nodeId);
    const netCount = this.nodes.size - oldIds.size + uniqueNew.size;
    if (netCount > this.maxNodes) {
      this.fullDirty = true;
      this.dirtyRoots.clear();
      return false;
    }

    const oldParent = this.parentById.get(rootId);

    // Clear all obsolete nodes and backendDOMNodeId mappings (including rootId's old backendDOMNodeId).
    for (const id of oldIds) {
      const existing = this.nodes.get(id);
      if (existing?.backendDOMNodeId !== undefined && this.backendToNodeId.get(existing.backendDOMNodeId) === id) {
        this.backendToNodeId.delete(existing.backendDOMNodeId);
      }
      this.parentById.delete(id);
      this.dirtyRoots.delete(id);
      this.nodes.delete(id);
    }

    // Insert replacement subtree and clear any stale backend mapping on overwritten IDs.
    for (const n of updatedNodes) {
      const prev = this.nodes.get(n.nodeId);
      if (prev?.backendDOMNodeId !== undefined && this.backendToNodeId.get(prev.backendDOMNodeId) === n.nodeId) {
        this.backendToNodeId.delete(prev.backendDOMNodeId);
      }
      this.nodes.set(n.nodeId, n);
      if (n.backendDOMNodeId !== undefined) this.backendToNodeId.set(n.backendDOMNodeId, n.nodeId);
      if (n.nodeId === rootId && oldParent) this.parentById.set(rootId, oldParent);
      else if (n.parentId) this.parentById.set(n.nodeId, n.parentId);
      for (const cid of n.childIds ?? []) this.parentById.set(cid, n.nodeId);
    }
    this.dirtyRoots.delete(rootId);
    this.incrementalPatches++;
    return true;
  }

  getNode(nodeId: string): IndexedAXNode | undefined {
    return this.nodes.get(nodeId);
  }

  needsFullRebuild(epoch: number): boolean {
    return this.fullDirty || epoch !== this.epoch;
  }

  stats(): SnapshotIndexStats {
    return {
      epoch: this.epoch,
      nodeCount: this.nodes.size,
      dirtyCount: this.dirtyRoots.size,
      fullDirty: this.fullDirty,
      fullCaptures: this.fullCaptures,
      incrementalPatches: this.incrementalPatches,
    };
  }
}
