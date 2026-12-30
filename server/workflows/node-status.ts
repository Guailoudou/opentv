import { STALE_TRIGGER_KEYS } from '../../shared/canvas-graph.ts';
import { resolveModelAlias } from '../../shared/model-presets.ts';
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
  /**
   * Fingerprint verdicts by node id: true when the selected take's input
   * fingerprint matches the saved inputs (the warning is already false,
   * even for connected or configured inputs the take fields cannot vouch
   * for), false when it does not (the saved inputs differ from the ones
   * that produced the take, vetoing the take-field shortcut below).
   */
  falseWarningProofs?: ReadonlyMap<string, boolean>;
}

interface SaveIndexes {
  previousById: Map<string, CanvasNode>;
  incomingById: Map<string, CanvasNode>;
  /** target id -> source ids, over previous and incoming edges combined. */
  sourcesByTarget: Map<string, Set<string>>;
  relevantEdges: (edges: CanvasEdge[], targets: Set<string>) => string[];
}

// One merge pass shares a context across nodes; build its indexes once
// instead of rescanning every node and edge for each settled media node.
const saveIndexes = new WeakMap<CanvasSaveContext, SaveIndexes>();

function indexesFor(context: CanvasSaveContext): SaveIndexes {
  let indexes = saveIndexes.get(context);
  if (indexes) return indexes;
  const sourcesByTarget = new Map<string, Set<string>>();
  for (const edge of [...context.previousEdges, ...(context.incomingEdges ?? [])]) {
    const sources = sourcesByTarget.get(edge.target) ?? new Set<string>();
    sources.add(edge.source);
    sourcesByTarget.set(edge.target, sources);
  }
  indexes = {
    previousById: new Map(context.previousNodes.map(node => [node.id, node])),
    incomingById: new Map(context.incomingNodes.map(node => [node.id, node])),
    sourcesByTarget,
    relevantEdges: (edges, targets) => edges
      .filter(edge => targets.has(edge.target))
      .map(edge => [edge.source, edge.target, edge.sourceHandle ?? '', edge.targetHandle ?? ''].join('\0'))
      .sort(),
  };
  saveIndexes.set(context, indexes);
  return indexes;
}

/**
 * True when nothing that feeds this node's generation changed in the save:
 * its own generation inputs, every connected upstream node's inputs and
 * outputs, and the edges into it and its ancestors. A legacy Undo of an
 * upstream edit, a generation-setting edit or a rewiring changes at least
 * one of these, while an older client's unchanged lookup changes none.
 */
function upstreamInputsUnchanged(nodeId: string, context: CanvasSaveContext): boolean {
  const { previousById, incomingById, sourcesByTarget, relevantEdges } = indexesFor(context);
  const ancestors = new Set<string>();
  const queue = [nodeId];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const source of sourcesByTarget.get(current) ?? []) {
      if (!seen.has(source)) {
        seen.add(source);
        ancestors.add(source);
        queue.push(source);
      }
    }
  }
  if (context.incomingEdges) {
    const targets = new Set([nodeId, ...ancestors]);
    const before = relevantEdges(context.previousEdges, targets);
    const after = relevantEdges(context.incomingEdges, targets);
    if (before.length !== after.length || before.some((edge, index) => edge !== after[index])) return false;
  }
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

// Self-edit warnings from the web store (both locales; the zh copy is
// built from code points to keep source literals CJK-free). Upstream
// warnings name the source node and are never cleared by the take-field
// shortcut below; only a fingerprint verdict can clear them.
const SELF_STALE_REASONS = new Set([
  'Parameters changed',
  String.fromCharCode(0x53c2, 0x6570, 0x5df2, 0x4fee, 0x6539),
]);

// Generation inputs a take does not record. A warning-only Undo (optimize a
// prompt, revert it, then Undo) and an unchanged older-client lookup send
// byte-identical saves, so the only distinguishing evidence is the selected
// take itself: when it proves the current inputs are the ones that produced
// it, the warning is already false and clearing it spends nothing. Without
// a fingerprint match, inputs the take cannot vouch for must be unset, and
// any connected upstream node (whose text is folded into the take prompt)
// disqualifies the shortcut.
const UNRECORDED_GENERATION_KEYS: ReadonlyArray<keyof CanvasNodeData> = [
  'negativePrompt', 'dialogueText', 'speakerVoice', 'generateAudio', 'seed',
  'presets', 'inputAssets', 'imageMask', 'imageExpand', 'referenceLinks',
  'scriptShots', 'videoUpscaleUrl', 'outputText',
];

// The take records the model the provider used, which may be the resolved
// id behind the node's alias (or the account-prefixed form of it). Compare
// both sides through the same alias resolution so only a real model change
// counts; an unresolvable skew keeps the warning, the safe direction.
function sameModel(nodeModel: string | undefined, takeModelId: string | undefined): boolean {
  if (!nodeModel || !takeModelId) return true;
  const normalize = (model: string) => resolveModelAlias(model.trim().replace(/^opendesign:/, ''));
  return normalize(nodeModel) === normalize(takeModelId);
}

function warningAlreadyFalse(
  incoming: CanvasNode,
  previous: CanvasNodeData,
  context?: CanvasSaveContext,
): boolean {
  // A fingerprint verdict covers every captured input, including connected
  // upstream text and configured settings the take fields do not record, so
  // it settles upstream warnings as well as self-edit ones: restoring the
  // upstream inputs the take was generated from makes the warning false,
  // while a genuine upstream change mismatches. A mismatch also catches
  // settings cleared after generation, which leave no trace in the take
  // fields and would otherwise look already false.
  const proof = context?.falseWarningProofs?.get(incoming.id);
  if (proof !== undefined) return proof;
  if (!previous.staleReason || !SELF_STALE_REASONS.has(previous.staleReason)) return false;
  if (context && (indexesFor(context).sourcesByTarget.get(incoming.id)?.size ?? 0) > 0) return false;
  const take = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  if (!take || (previous.prompt?.trim() ?? '') !== take.prompt.trim()) return false;
  if (!sameModel(previous.model, take.modelId)) return false;
  // Settings the take recorded (resolved values, so an unset node field is
  // not a mismatch): an explicit node value that differs is a real edit
  // whose warning must survive.
  const recorded: Array<[unknown, unknown]> = [
    [previous.providerId, take.providerId],
    [previous.mode, take.mode],
    [previous.outscale, take.outscale],
    [previous.aspectRatio, take.aspectRatio],
    [previous.resolution, take.resolution],
    [previous.durationSec, take.durationSec],
    [previous.voiceId, take.voiceId],
  ];
  if (recorded.some(([nodeValue, takeValue]) =>
    nodeValue !== undefined && takeValue !== undefined && nodeValue !== takeValue)) return false;
  return UNRECORDED_GENERATION_KEYS.every(key => {
    const value = previous[key];
    return value === undefined || value === false || value === '' ||
      (Array.isArray(value) && value.length === 0);
  });
}

function restoredSelection(previous: CanvasNodeData, data: CanvasNodeData, settledMedia: boolean) {
  const history = previous.takeHistory;
  const sent = data.takeHistory;
  // Undo can restore a different selection from before recovery appended a take.
  // Resolve an implicit selection against that snapshot before extending it.
  return settledMedia && history && sent && sent.length > 0 && history.length > sent.length &&
    sent.every((take, index) => take.id === history[index].id)
    ? { takeHistory: history, activeTakeIndex: data.activeTakeIndex ?? sent.length - 1 }
    : undefined;
}

function settledMediaNode(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean) {
  return mediaBatches && (incoming.type === 'image' || incoming.type === 'video') &&
    (previous.status === 'completed' || previous.status === 'error');
}

// Evidence the save is an older client's lookup rather than an Undo: it
// rewrites the settled status/errors, or it predates a delivered take.
function lookupEvidence(incoming: CanvasNode, previous: CanvasNodeData, settledMedia: boolean) {
  const { data } = incoming;
  return data.status !== previous.status || data.errorMessage !== previous.errorMessage ||
    data.errorCode !== previous.errorCode || restoredSelection(previous, data, settledMedia);
}

/**
 * True when a fingerprint verdict could settle this save's self-edit
 * warning, so the check is worth its file hashing. Lookup evidence, a
 * history restore and changed inputs never reach the fingerprint: the
 * first two decide the warning on their own, and changed inputs are an
 * Undo reverting an edit rather than a warning-only save.
 */
export function falseWarningProofCandidate(
  incoming: CanvasNode,
  previous: CanvasNodeData,
  mediaBatches: boolean,
  historyRestore: boolean,
  context: CanvasSaveContext,
): boolean {
  const settledMedia = settledMediaNode(incoming, previous, mediaBatches);
  if (!settledMedia || historyRestore || !previous.stale || incoming.data.stale) return false;
  if (!sameMediaSelection(previous, incoming.data) || lookupEvidence(incoming, previous, settledMedia)) return false;
  const take = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  if ((!take?.inputFingerprint && !take?.generationFingerprint) || !take.outputAssets?.length) return false;
  return generationInputsEqual(previous, incoming.data, false) &&
    upstreamInputsUnchanged(incoming.id, context);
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
  const settledMedia = settledMediaNode(incoming, previous, mediaBatches);
  const restored = restoredSelection(previous, data, settledMedia);
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (settledMedia && sameMediaSelection(previous, data)) {
    // Legacy Undo restores the settled order fields along with whatever it
    // reverts. Protect a cleared warning when the save carries a lookup
    // update, predates its delivery, or leaves every generation input --
    // the node's own settings, its upstream nodes and their edges --
    // untouched, so an older client's unchanged lookup cannot drop it while
    // an Undo of any of those edits still clears it. Lookup evidence keeps
    // the warning even when it looks false: a setting cleared after
    // generation (seed, negative prompt) leaves no trace in the take, so
    // only an unchanged save may clear a warning the take vouches against.
    // Only a save that is actually clearing a warning pays for the upstream
    // comparison, so position-only saves on large canvases skip traversal.
    const clearing = previous.stale && !data.stale && !historyRestore;
    const lookup = clearing && (lookupEvidence(incoming, previous, settledMedia) ||
      (!warningAlreadyFalse(incoming, previous, context) &&
        generationInputsEqual(previous, data, false) &&
        (!context || upstreamInputsUnchanged(incoming.id, context))));
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      ...(lookup && {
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
