import { STALE_TRIGGER_KEYS } from '../../shared/canvas-graph.ts';
import type { CanvasEdge, CanvasNode, CanvasNodeData, NodeStatus, WorkflowJob } from '../../shared/types.ts';

export const transientExecutionKeys = new Set([
  'status', 'lastJobId', 'videoOrderCheck', 'lastDurationMs', 'errorMessage', 'errorCode', 'rejectedImage', 'batchWarning',
  'stale', 'staleReason', 'staleSince',
]);

function sameMediaSelection(previous: CanvasNodeData, incoming: CanvasNodeData) {
  const selected = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  const outputs = previous.outputAssets ?? [];
  return selected && previous.lastJobId === incoming.lastJobId &&
    selected.id === incoming.takeHistory?.at(incoming.activeTakeIndex ?? -1)?.id &&
    outputs.length === (incoming.outputAssets?.length ?? 0) &&
    outputs.every((asset, index) => asset.id === incoming.outputAssets?.[index]?.id);
}

// Generation settings that do not mark a node stale on their own, but whose
// revert still identifies a save as a legacy Undo rather than a lookup.
const EXTRA_GENERATION_KEYS: ReadonlyArray<keyof CanvasNodeData> = [
  'batchCount', 'imageBackground', 'fps', 'width', 'height', 'storyIdea',
  'keepClipAudio', 'burnSubtitles', 'editorTimeline', 'stage3d',
];

function fieldEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      // fail-open: unserializable values simply count as changed
      return false;
    }
  }
  return false;
}

function generationInputsEqual(
  previous: CanvasNodeData,
  incoming: CanvasNodeData,
  includeOutputs: boolean,
): boolean {
  for (const key of STALE_TRIGGER_KEYS) {
    // The settled selection is already matched by id; asset metadata can be
    // filled in server-side after the older client loaded the canvas.
    if (key === 'outputAssets' && !includeOutputs) continue;
    if (!fieldEqual(previous[key], incoming[key])) return false;
  }
  return EXTRA_GENERATION_KEYS.every(key => fieldEqual(previous[key], incoming[key]));
}

export interface CanvasSaveContext {
  previousNodes: CanvasNode[];
  incomingNodes: CanvasNode[];
  previousEdges: CanvasEdge[];
  /** Undefined when the save carries nodes only; edges are then unchanged. */
  incomingEdges?: CanvasEdge[];
}

/**
 * True when nothing that feeds this node's generation changed in the save:
 * its own generation inputs, every connected upstream node's inputs and
 * outputs, and the edges into it and its ancestors. A legacy Undo of an
 * upstream edit, a generation-setting edit or a rewiring changes at least
 * one of these, while an older client's unchanged lookup changes none.
 */
function upstreamInputsUnchanged(nodeId: string, context: CanvasSaveContext): boolean {
  const previousEdges = context.previousEdges;
  const incomingEdges = context.incomingEdges ?? previousEdges;
  const ancestors = new Set<string>();
  const queue = [nodeId];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const edge of [...previousEdges, ...incomingEdges]) {
      if (edge.target === current && !seen.has(edge.source)) {
        seen.add(edge.source);
        ancestors.add(edge.source);
        queue.push(edge.source);
      }
    }
  }
  if (context.incomingEdges) {
    const relevant = (edges: CanvasEdge[]) => edges
      .filter(edge => edge.target === nodeId || ancestors.has(edge.target))
      .map(edge => [edge.source, edge.target, edge.sourceHandle ?? '', edge.targetHandle ?? ''].join('\0'))
      .sort();
    const before = relevant(previousEdges);
    const after = relevant(incomingEdges);
    if (before.length !== after.length || before.some((edge, index) => edge !== after[index])) return false;
  }
  const previousById = new Map(context.previousNodes.map(node => [node.id, node]));
  const incomingById = new Map(context.incomingNodes.map(node => [node.id, node]));
  for (const id of ancestors) {
    const previous = previousById.get(id);
    const incoming = incomingById.get(id);
    if (!previous) continue;
    // A nodes-only save may carry just the edited node; a full canvas save
    // that drops an ancestor is an Undo of its creation or connection.
    if (!incoming) {
      if (context.incomingEdges) return false;
      continue;
    }
    if (incoming.type !== previous.type) return false;
    if (!generationInputsEqual(previous.data, incoming.data, true)) return false;
  }
  return true;
}

export function retainOrderState(
  incoming: CanvasNode,
  previous: CanvasNodeData,
  mediaBatches: boolean,
  historyRestore = false,
  context?: CanvasSaveContext,
) {
  const { batchWarning, videoOrderCheck, status, errorMessage, errorCode } = previous;
  const { data } = incoming;
  const settledMedia = mediaBatches && (incoming.type === 'image' || incoming.type === 'video') &&
    (status === 'completed' || status === 'error');
  const history = previous.takeHistory;
  const sent = data.takeHistory;
  // Undo can restore a different selection from before recovery appended a take.
  // Resolve an implicit selection against that snapshot before extending it.
  const restored = settledMedia && history && sent && sent.length > 0 && history.length > sent.length &&
    sent.every((take, index) => take.id === history[index].id)
    ? { takeHistory: history, activeTakeIndex: data.activeTakeIndex ?? sent.length - 1 }
    : undefined;
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (settledMedia && sameMediaSelection(previous, data)) {
    // Legacy Undo restores the settled order fields along with whatever it
    // reverts. Protect a cleared warning when the save carries a lookup
    // update, predates its delivery, or leaves every generation input --
    // the node's own settings, its upstream nodes and their edges --
    // untouched, so an older client's unchanged lookup cannot drop it while
    // an Undo of any of those edits still clears it.
    const lookup = data.status !== status || data.errorMessage !== errorMessage || data.errorCode !== errorCode || restored ||
      (generationInputsEqual(previous, data, false) &&
        (!context || upstreamInputsUnchanged(incoming.id, context)));
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      ...(previous.stale && !data.stale && !historyRestore && lookup && {
        stale: true, staleReason: previous.staleReason, staleSince: previous.staleSince,
      }),
      ...restored } };
  }
  if (!restored && data.batchWarning === batchWarning && data.videoOrderCheck === videoOrderCheck) return incoming;
  return { ...incoming, data: { ...data, batchWarning, videoOrderCheck, ...restored } };
}
export function classifyNodeStatusPatch(extra: Partial<CanvasNodeData>) {
  for (const key of Object.keys(extra)) {
    if (key !== 'adaptFrameReview' && !transientExecutionKeys.has(key)) return 'node_output';
  }
  return 'transient';
}

function hasNodeOutput(node: CanvasNode): boolean {
  return Boolean(
    (node.data.outputAssets && node.data.outputAssets.length > 0) ||
      (typeof node.data.outputText === 'string' && node.data.outputText.length > 0),
  );
}

export function settledIdleStatus(node: CanvasNode): NodeStatus {
  return hasNodeOutput(node) ? 'completed' : 'idle';
}

export function staleErrorUpdates(nodes: CanvasNode[], planned: (id: string) => boolean) {
  const updates = new Map<string, { status: (node: CanvasNode) => NodeStatus; extra: Partial<CanvasNodeData> }>();
  for (const { id, data } of nodes) {
    if (!planned(id) || !(data.status === 'error' || data.errorMessage || data.errorCode)) continue;
    updates.set(id, {
      status: node => node.data.status === 'error' ? settledIdleStatus(node) : node.data.status,
      extra: { errorMessage: undefined },
    });
  }
  return updates;
}

export function finishUnstartedJob(existingJob: WorkflowJob, frameError: string | undefined, cancelledMessage: string): WorkflowJob {
  return {
    ...existingJob,
    status: frameError ? 'error' : 'cancelled',
    progress: 100,
    queueAhead: undefined,
    queueReason: undefined,
    videoDispatch: undefined,
    error: frameError,
    message: frameError ?? cancelledMessage,
    finishedAt: new Date().toISOString(),
  };
}
