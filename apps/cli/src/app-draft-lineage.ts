/**
 * Apps not published yet, in Lineage (new-user test V18 p8, item 9): a hand-built App with two tiles on a
 * certified saved query was missing from that query's graph, and "Apps 1" counted only the published one.
 * Lineage is compiled from the project files; an App being built lives in App Studio's local store, so its
 * App node and the saved queries its tiles read are added on top of the compiled graph.
 */
import { LineageGraph } from '@zlens/core';

export interface AppDraftLineageInput {
  /** The App Studio draft's id. */
  id: string;
  name: string;
  domain?: string;
  /** Saved queries its tiles read, by name. */
  blockNames: string[];
  /** Saved queries its tiles read, by file path. */
  blockPaths: string[];
}

/** The node id of an App not published yet. */
export function appDraftLineageNodeId(draftId: string): string {
  return `app:draft:${draftId}`;
}

/**
 * A copy of `graph` with each App not published yet as an App node, fed by the saved queries its tiles read.
 * The compiled graph is cached and shared, so it is never changed. A draft whose tiles read no saved query in
 * the graph adds nothing.
 */
export function withAppDraftLineage(graph: LineageGraph, drafts: AppDraftLineageInput[]): LineageGraph {
  if (drafts.length === 0) return graph;
  const json = graph.toJSON();
  const blockByName = new Map<string, string>();
  const blockByPath = new Map<string, string>();
  for (const node of json.nodes) {
    if (node.type !== 'block') continue;
    blockByName.set(node.name, node.id);
    const filePath = typeof node.metadata?.filePath === 'string' ? node.metadata.filePath.replaceAll('\\', '/') : '';
    if (filePath) blockByPath.set(filePath, node.id);
  }
  const planned = drafts.flatMap((draft) => {
    const blockIds = new Set<string>();
    for (const name of draft.blockNames) {
      const id = blockByName.get(name);
      if (id) blockIds.add(id);
    }
    for (const path of draft.blockPaths) {
      const id = blockByPath.get(path.replaceAll('\\', '/').replace(/^\.\//, ''));
      if (id) blockIds.add(id);
    }
    return blockIds.size > 0 ? [{ draft, blockIds: [...blockIds].sort() }] : [];
  });
  if (planned.length === 0) return graph;
  const copy = LineageGraph.fromJSON(json);
  for (const { draft, blockIds } of planned) {
    const appId = appDraftLineageNodeId(draft.id);
    if (copy.getNode(appId)) continue;
    copy.addNode({
      id: appId,
      type: 'app',
      layer: 'consumption',
      name: draft.name,
      ...(draft.domain ? { domain: draft.domain } : {}),
      status: 'draft',
      metadata: { appDraftId: draft.id, published: false },
    });
    for (const blockId of blockIds) copy.addEdge({ source: blockId, target: appId, type: 'contains' });
  }
  return copy;
}
