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
};

export class SnapshotIndex {
  private epoch = -1;
  private nodes = new Map<string, IndexedAXNode>();
  private parentById = new Map<string, string>();
  private backendToNodeId = new Map<number, string>();
  private dirtyRoots = new Set<string>();
  private fullDirty = true;
  private readonly maxNodes: number;
  private readonly maxDirtyRoots: number;

  constructor(opts: { maxNodes?: number; maxDirtyRoots?: number } = {}) {
    this.maxNodes = opts.maxNodes ?? 50_000;
    this.maxDirtyRoots = opts.maxDirtyRoots ?? 64;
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
    return true;
  }

  /** Mark a node (by AX nodeId or backendDOMNodeId) dirty; escalates to fullDirty on broad churn. */
  markDirty(idOrBackend: string | number): void {
    if (this.fullDirty) return;
    const nodeId = typeof idOrBackend === "number" ? this.backendToNodeId.get(idOrBackend) : idOrBackend;
    if (!nodeId || !this.nodes.has(nodeId)) {
      this.fullDirty = true;
      return;
    }
    this.dirtyRoots.add(nodeId);
    if (this.dirtyRoots.size > this.maxDirtyRoots || (this.nodes.size >= 32 && this.dirtyRoots.size > this.nodes.size * 0.2)) {
      this.fullDirty = true;
      this.dirtyRoots.clear();
    }
  }

  /** Coalesce dirty roots by dropping any dirty node that already has a dirty ancestor. */
  coalescedDirtyRoots(): string[] {
    if (this.fullDirty) return [];
    const out: string[] = [];
    for (const id of this.dirtyRoots) {
      let cur = this.parentById.get(id);
      let covered = false;
      while (cur) {
        if (this.dirtyRoots.has(cur)) { covered = true; break; }
        cur = this.parentById.get(cur);
      }
      if (!covered) out.push(id);
    }
    return out;
  }

  /** Patch a single dirty subtree in place; returns false if full rebuild is required. */
  patchSubtree(epoch: number, rootId: string, updatedNodes: IndexedAXNode[]): boolean {
    if (this.fullDirty || epoch !== this.epoch || !this.nodes.has(rootId)) return false;
    if (this.nodes.size + updatedNodes.length > this.maxNodes) {
      this.fullDirty = true;
      return false;
    }
    // Remove old descendants of rootId
    const removeSubtree = (id: string) => {
      const existing = this.nodes.get(id);
      if (!existing) return;
      for (const cid of existing.childIds ?? []) removeSubtree(cid);
      if (id !== rootId) {
        if (existing.backendDOMNodeId !== undefined) this.backendToNodeId.delete(existing.backendDOMNodeId);
        this.parentById.delete(id);
        this.dirtyRoots.delete(id);
        this.nodes.delete(id);
      }
    };
    removeSubtree(rootId);

    const oldParent = this.parentById.get(rootId);
    for (const n of updatedNodes) {
      this.nodes.set(n.nodeId, n);
      if (n.backendDOMNodeId !== undefined) this.backendToNodeId.set(n.backendDOMNodeId, n.nodeId);
      if (n.nodeId === rootId && oldParent) this.parentById.set(rootId, oldParent);
      else if (n.parentId) this.parentById.set(n.nodeId, n.parentId);
      for (const cid of n.childIds ?? []) this.parentById.set(cid, n.nodeId);
    }
    this.dirtyRoots.delete(rootId);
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
    };
  }
}
