import { falseWarningProofCandidate, transientExecutionKeys, type CanvasSaveContext } from './node-status.ts';
import { imageInputKey } from '../../shared/rejected-image.ts';
import { isVideoEditOrder, workflowEditOrders } from '../../shared/video-order-inputs.ts';
import { fluxVideo, type VideoUpscaleReview } from '../../shared/video-upscale.ts';
import { referencePlan, withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { referenceProtocol, unsupportedReferenceOptions, type ReferenceReview } from '../../shared/video-references.ts';
import type { ProviderService } from '../providers/store.ts';
import type { UpscaleReview } from '../../shared/runway.ts';
import { isTemplateMedia } from '../../shared/media-refs.ts';
import { localizeTemplateInputs, templateImageCachePath } from './template-inputs.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolveCanvasVideoMode, validationMessage, canvasMediaInputs, getOrderedIncomingEntries, isWorkflowSource, collectConsumedNodeMediaRefs, NodeValidationError, applyNodeOverrides, validateCanvasWorkflowInputs } from '../../shared/node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasEdge, CanvasNode, NodeTake, ModelDescriptor, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import { reviewModel, reviewRow, type RunChoice, type RunConfirmation, type RunReview, type RunRow } from '../../shared/run-review.ts';
import type { VideoSpec, WorkflowScope } from '../../shared/workflow-scope.ts';
import { CanvasRevisionConflictError, type ProjectStore } from '../projects/store.ts';
import { resolveInputAsset, unresolvedInputReason, type ProjectAccess } from '../projects/source-access.ts';
import { assertValidMediaInputs } from '../media/validate-media.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function fileDigest(store: ProjectStore, projectId: string, relativePath: string, canAccessProject: ProjectAccess | undefined) {
  const path = await resolveInputAsset(store, projectId, relativePath, canAccessProject);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Recovery only checks the submitted images. Other media can be offline.
export async function matchesOrderImages(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode, order: VideoOrder, canAccessProject?: ProjectAccess) {
  const snapshot = order.imageInputs;
  if (!snapshot || imageInputKey(canvas, node, project.entities) !== snapshot.key) return false;
  // Resolve each URL before collecting references, which deduplicates by path.
  const sources = new Set(canvas.edges.filter(edge => edge.target === node.id).map(edge => edge.source));
  canvas = { ...canvas, nodes: canvas.nodes.map(source => {
    if (!sources.has(source.id) || !source.data.outputAssets) return source;
    const outputAssets = source.data.outputAssets.map(ref => ref.kind === 'image' && isTemplateMedia(ref)
      ? { ...ref, relativePath: templateImageCachePath(ref) } : ref);
    return { ...source, data: { ...source.data, outputAssets } };
  }) };
  const images = new Set<string>();
  const entities = isVideoEditOrder(order) ? undefined : project.entities;
  for (const ref of collectConsumedNodeMediaRefs(canvas, node, { entities })) {
    if (ref.kind !== 'image') continue;
    const source = ref.sourceProjectId || project.id;
    const path = ref.relativePath;
    if (path.trim().replaceAll('\\', '/').replace(/^\/+/, '').startsWith('remote/')) return false;
    if (!snapshot.digest) continue;
    try {
      images.add(await fileDigest(store, source, path, canAccessProject));
    } catch (error) {
      if (source !== project.id && error instanceof Error && error.message === `Project not found: ${source}`) return false;
      if (unresolvedInputReason(error) !== 'unreadable' || (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return !snapshot.digest || digest([...images].sort()) === snapshot.digest;
}

// Exclude execution state and the available versions. Editing the request, its incoming
// connections or the selected upstream take must invalidate the previous result.
export async function captureRunInputs(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode,
  canAccessProject: ProjectAccess | undefined, plannedUpstreamNodeIds?: ReadonlySet<string>,
  model?: ModelDescriptor) {
  const { takeHistory, activeTakeIndex, lastCostUsd, outputAssets, outputText, ...inputs } = node.data;
  for (const key of transientExecutionKeys) delete inputs[key];
  const incoming = canvas.edges.filter(edge => edge.target === node.id).map(edge => {
    const source = canvas.nodes.find(n => n.id === edge.source);
    return [edge, source?.data.activeTakeIndex, source?.data.outputText, source?.data.outputAssets, source?.data.prompt];
  });
  canvas = await localizeTemplateInputs(store, project, canvas, node, plannedUpstreamNodeIds, canAccessProject, undefined, model);
  const files: string[] = [];
  const images = new Set<string>();
  for (const ref of collectConsumedNodeMediaRefs(canvas, node, { entities: project.entities, plannedUpstreamNodeIds, model })) {
    try {
      const hash = await fileDigest(store, ref.sourceProjectId || project.id, ref.relativePath, canAccessProject);
      files.push(hash);
      if (ref.kind === 'image') images.add(hash);
    } catch {
      throw new NodeValidationError('无法读取输入素材，请检查原文件。 Check the source file before running.', 'media_input_missing');
    }
  }
  // Keep the inputs observed before dispatch. The gateway may resolve a
  // different video spec, but files and upstream takes can change in flight.
  return structuredClone({
    imageDigest: images.size ? digest([...images].sort()) : undefined,
    projectId: project.id, canvasId: canvas.id, nodeId: node.id, inputs, incoming,
    aspectRatio: project.aspectRatio, entities: project.entities, lock: canvas.consistencyLock, files,
  });
}

export function fingerprint(snapshot: Awaited<ReturnType<typeof captureRunInputs>>, spec?: Partial<VideoSpec>) {
  const { projectId, canvasId, nodeId, inputs, incoming, aspectRatio, entities, lock, files } = snapshot;
  const request = {
    ...inputs,
    ...(spec?.durationSec !== undefined ? { durationSec: spec.durationSec } : {}),
    ...(spec?.resolution !== undefined ? { resolution: spec.resolution } : {}),
  };
  return digest([projectId, canvasId, nodeId, request, incoming, aspectRatio, entities, lock, files]);
}

// Node fields that never change what a take was generated from. The batch
// count is compared separately wherever a batch identity matters, and the
// review fields only record verdicts about an already generated result.
const NON_GENERATION_KEYS = [
  'label', 'title', 'batchCount', 'adaptFrameReview', 'adaptFilmReview', 'adaptContinuity',
  'autoCreateWorkflow', 'uploadState', 'voiceSource', 'previousVoice',
];

// Object member order can change when a canvas is serialized by another
// client; it is not an edit. Arrays keep their order.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item)]));
}

// Asset identity without display metadata the server may fill in later
// (name, url, dimensions); consumed file contents are hashed separately.
function assetCore(ref: unknown): unknown {
  if (!ref || typeof ref !== 'object') return ref;
  const { id, relativePath, sourceProjectId, kind, role, category } = ref as AssetRef;
  return { id, relativePath, sourceProjectId, kind, role, category };
}

/**
 * Fingerprint of the generation-relevant inputs only. Unlike fingerprint()
 * above, which also identifies batches and orders recorded by older
 * versions, this one is stored on the take so a later save can prove the
 * selected take still matches its inputs after a rename, a batch-count
 * change or a serialized field reorder.
 */
export function generationFingerprint(
  snapshot: Awaited<ReturnType<typeof captureRunInputs>>, spec?: Partial<VideoSpec>,
) {
  const { projectId, canvasId, nodeId, inputs, incoming, aspectRatio, entities, lock, files } = snapshot;
  const request: Record<string, unknown> = { ...inputs };
  for (const key of NON_GENERATION_KEYS) delete request[key];
  if (Array.isArray(request.inputAssets)) request.inputAssets = request.inputAssets.map(assetCore);
  if (spec?.durationSec !== undefined) request.durationSec = spec.durationSec;
  if (spec?.resolution !== undefined) request.resolution = spec.resolution;
  const edges = incoming.map((entry) => {
    const [edge, activeTakeIndex, outputText, outputAssets, prompt] = entry as
      [CanvasEdge, number | undefined, string | undefined, AssetRef[] | undefined, string | undefined];
    return [
      [edge.source, edge.target, edge.sourceHandle ?? null, edge.targetHandle ?? null],
      activeTakeIndex, outputText,
      Array.isArray(outputAssets) ? outputAssets.map(assetCore) : outputAssets,
      prompt,
    ];
  });
  return digest(canonical(['generation-v1', projectId, canvasId, nodeId, request, edges,
    aspectRatio, entities, lock, files]));
}

/** Generation fingerprint for a take being recorded, or undefined when the
 * captured inputs no longer match the submitted batch they would describe.
 * Automatic selection persists the resolved model/provider on the node after
 * capture, so the fingerprint describes that settled node; the submitted
 * input fingerprint stays as sent. */
export function submittedGenerationFingerprint(
  snapshot: Awaited<ReturnType<typeof captureRunInputs>> | undefined,
  pendingFingerprint: string | undefined, spec?: Partial<VideoSpec>,
  resolved?: { model: string; providerId?: string },
) {
  if (!snapshot || (pendingFingerprint && fingerprint(snapshot) !== pendingFingerprint)) return undefined;
  return generationFingerprint(resolved
    ? { ...snapshot, inputs: { ...snapshot.inputs, ...resolved } } : snapshot, spec);
}

async function takeFileDigests(store: ProjectStore, projectId: string, assets: AssetRef[],
  canAccessProject: ProjectAccess | undefined) {
  const files = [];
  for (const ref of assets) {
    files.push([ref.id, ref.relativePath, await fileDigest(store, ref.sourceProjectId || projectId, ref.relativePath, canAccessProject)]);
  }
  return files;
}

export async function takeFingerprints(store: ProjectStore, projectId: string, inputs: string | undefined, assets: AssetRef[],
  canAccessProject: ProjectAccess | undefined, generationInputs?: string) {
  const files = await takeFileDigests(store, projectId, assets, canAccessProject);
  return {
    inputFingerprint: inputs ? digest([inputs, files]) : undefined,
    generationFingerprint: generationInputs ? digest([generationInputs, files]) : undefined,
    outputDigest: digest(files.map((file, index) => [assets[index].kind, file[2]])),
  };
}

export async function prepareTakeHistory(store: ProjectStore, projectId: string, take: NodeTake, comparison: CanvasNode,
  inputs: string | undefined, canAccessProject: ProjectAccess | undefined, generationInputs?: string) {
  // Compare against the selection before the batch, not its intermediate takes.
  const prior = comparison.data.takeHistory?.at(comparison.data.activeTakeIndex ?? -1);
  let priorDigest: string | undefined;
  if (take.outputAssets?.length) {
    const fingerprints = await takeFingerprints(store, projectId, inputs, take.outputAssets, canAccessProject, generationInputs)
      // fail-open: missing fingerprints disable reuse without discarding saved media.
      .catch(() => undefined);
    if (fingerprints) Object.assign(take, fingerprints);
    if (take.outputDigest && prior?.outputAssets?.length && !prior.outputDigest) {
      const previous = await takeFingerprints(store, projectId, undefined, prior.outputAssets, canAccessProject)
        // fail-open: an unavailable older asset must not prevent saving the new result.
        .catch(() => undefined);
      priorDigest = previous?.outputDigest;
    }
  }
  return (existing: CanvasNode) => {
    const history = [...(existing.data.takeHistory ?? [])];
    if (priorDigest && prior) {
      const index = history.findIndex(item => item.id === prior.id);
      if (index >= 0) history[index] = { ...history[index], outputDigest: priorDigest };
    }
    return { takeHistory: [...history, take], activeTakeIndex: history.length };
  };
}

// A warning-only legacy Undo of a connected or configured node is
// byte-identical to an unchanged lookup, and the take fields alone cannot
// vouch for seed, negative prompt or upstream text. The take's fingerprints
// can: they hash every captured generation input, the incoming edges and
// upstream outputs, and the consumed file contents. A match proves the
// warning false, including an upstream warning whose inputs were restored;
// a mismatch proves the saved inputs differ from the captured ones (e.g. a
// seed cleared after generation), vetoing the take-field shortcut. Takes
// recorded before generationFingerprint existed only carry the legacy
// fingerprint, which also covers display metadata, so a rename or batch
// change makes it inconclusive: no verdict is recorded and the take-field
// shortcut decides, preserving pre-upgrade legacy Undo behavior. Only
// warning-clearing saves with unchanged inputs pay for hashing, and a
// failure to recompute leaves
// the take-field verdict in place.
/** Resolved-model lookup for proveFalseWarnings, fetching the catalog at
 * most once. Only a video node with an unset mode ever calls it. */
export function modelResolver(providers: {
  listModels?(opts?: { signal?: AbortSignal }): Promise<ModelDescriptor[]>;
}) {
  let models: Promise<ModelDescriptor[]> | undefined;
  return async (node: CanvasNode) => {
    if (!providers.listModels) return undefined;
    models ??= providers.listModels({});
    return reviewModel(node, await models);
  };
}

// Automatic model selection captures the inputs before the resolved
// model/provider are persisted on the node, so also try the snapshot
// without them when they match the take, and with the take's values when
// the node still leaves them unset. A different explicit model gets no
// variant and still vetoes.
function resolvedModelVariant(
  snapshot: Awaited<ReturnType<typeof captureRunInputs>>,
  data: CanvasNode['data'], take: NodeTake,
) {
  const alt = { ...snapshot, inputs: { ...snapshot.inputs } };
  if (data.model && data.model === take.modelId) {
    delete alt.inputs.model;
    if (data.providerId === take.providerId) delete alt.inputs.providerId;
  } else if (!data.model && take.modelId) {
    alt.inputs.model = take.modelId;
    alt.inputs.providerId = take.providerId;
  } else return undefined;
  return alt;
}

export async function proveFalseWarnings(
  store: ProjectStore,
  existing: CanvasDocument,
  incomingNodes: CanvasNode[],
  historyRestore: boolean,
  incomingEdges: CanvasEdge[] | undefined,
  existingById: Map<string, CanvasNode>,
  resolveModel?: (node: CanvasNode) => Promise<ModelDescriptor | undefined>,
): Promise<ReadonlyMap<string, boolean>> {
  const context: CanvasSaveContext = { previousNodes: existing.nodes, incomingNodes, previousEdges: existing.edges, incomingEdges };
  const candidates = incomingNodes.filter((incoming) => {
    const prev = existingById.get(incoming.id);
    return prev && falseWarningProofCandidate(incoming, prev.data, store.mediaBatches, historyRestore, context);
  });
  const proven = new Map<string, boolean>();
  if (!candidates.length) return proven;
  // fail-open: without the project the fingerprint cannot be recomputed
  const project = await store.getProject(existing.projectId).catch(() => undefined);
  if (!project) return proven;
  // Prove against the state being saved, not the settled state it replaces.
  const incomingById = new Map(incomingNodes.map((node) => [node.id, node]));
  const saved: CanvasDocument = {
    ...existing,
    nodes: existing.nodes.map((node) => incomingById.get(node.id) ?? node),
    edges: incomingEdges ?? existing.edges,
  };
  for (const incoming of candidates) {
    const prev = existingById.get(incoming.id)!;
    const take = prev.data.takeHistory!.at(prev.data.activeTakeIndex ?? -1)!;
    // External references can change behind an unchanged URL, and template
    // media localization may download; neither belongs in a canvas save.
    if (prev.data.referenceLinks?.length) continue;
    const sources = new Set(saved.edges.filter((edge) => edge.target === incoming.id).map((edge) => edge.source));
    if (saved.nodes.some((node) => sources.has(node.id) && node.data.outputAssets?.some(isTemplateMedia))) continue;
    // Generation captured the take with the resolved model. Without the
    // descriptor, a compatible video model with an unset mode can resolve
    // to text-to-video here and consume different references, so resolve
    // the model the same way reviewRun does. A failed lookup disables the
    // proof rather than vetoing the take-field shortcut on a guess.
    let model: ModelDescriptor | undefined;
    if (incoming.type === 'video' && !incoming.data.mode?.trim() && resolveModel) {
      try {
        model = await resolveModel(incoming);
      } catch {
        continue;
      }
    }
    const snapshot = await captureRunInputs(store, project, saved, incoming, undefined, undefined, model)
      // fail-open: unreadable inputs disable the proof, never the save
      .catch(() => undefined);
    if (!snapshot) continue;
    // Video takes fingerprint the resolved spec, which may fill in a
    // duration/resolution the node left unset. The recorded values may
    // only fill missing fields: an explicit current setting that differs
    // from the take is a real edit whose warning must survive.
    const recorded: Partial<VideoSpec> = {
      ...(incoming.data.durationSec === undefined && take.durationSec !== undefined
        ? { durationSec: take.durationSec } : {}),
      ...(incoming.data.resolution === undefined && take.resolution !== undefined
        ? { resolution: take.resolution } : {}),
    };
    const specs = [undefined, ...(Object.keys(recorded).length ? [recorded] : [])];
    const alt = resolvedModelVariant(snapshot, incoming.data, take);
    const snapshots = alt ? [snapshot, alt] : [snapshot];
    const variants = snapshots.flatMap((snap) => specs.flatMap((spec) => [
      ...(take.inputFingerprint ? [[fingerprint(snap, spec), take.inputFingerprint] as const] : []),
      ...(take.generationFingerprint
        ? [[generationFingerprint(snap, spec), take.generationFingerprint] as const] : []),
    ]));
    // Hash the output assets once for every spec and fingerprint variant.
    const files = await takeFileDigests(store, existing.projectId, take.outputAssets!, undefined)
      // fail-open: a missing output asset cannot prove the warning false
      .catch(() => undefined);
    if (!files) continue;
    const matched = variants.some(([inputs, stored]) => digest([inputs, files]) === stored);
    // A legacy-only take cannot distinguish a rename/batch change from a
    // genuine edit, so a mismatch records no verdict (see above).
    if (matched || take.generationFingerprint) proven.set(incoming.id, matched);
  }
  return proven;
}

export async function reviewRun(store: ProjectStore, projectId: string, canvasId: string, scope: WorkflowScope,
  revision: string, models: readonly ModelDescriptor[], canAccessProject: ProjectAccess, providers: ProviderService): Promise<RunReview> {
  const project = await store.getProject(projectId);
  const canvas = await store.getCanvas(projectId, canvasId);
  if (!revision || revision !== canvas.revision) throw new CanvasRevisionConflictError(revision, canvas.revision ?? '');
  const targets = new Set('nodeIds' in scope ? scope.nodeIds : canvas.nodes.map(n => n.id));
  const selected = canvas.nodes.filter(n => targets.has(n.id));
  if (!selected.length || targets.size !== selected.length) throw new NodeValidationError('Check the selected nodes again.');
  const nodes = selected.filter(n => !isWorkflowSource(canvas, n));
  const scheduled = new Set(nodes.map(node => node.id));
  // A single-node review can also be for an explicitly requested replacement.
  const recovering = workflowEditOrders(project, canvas.id, nodes.length > 1 ? nodes : []);
  const rows: RunRow[] = nodes.map(node => recovering.has(node.id)
    ? { id: node.id, label: node.data.label || node.id, state: 'run', choices: [] }
    : reviewRow(canvas, node, models, scheduled, project.aspectRatio));
  const verified = new Map<string, string>();
  for (const [i, node] of nodes.entries()) {
    if (recovering.has(node.id)) continue;
    const takes = node.data.takeHistory ?? [];
    const take = takes[node.data.activeTakeIndex ?? takes.length - 1];
    const assets = node.data.outputAssets;
    // An unchanged external URL can serve different media without changing the input fingerprint.
    if (node.data.referenceLinks?.length && referenceProtocol(reviewModel(node, models)?.compatible?.protocol)) continue;
    const canReuseUpscale = rows[i].state === 'confirm' && ('all' in scope || targets.size > 1);
    if ((rows[i].state !== 'run' && !canReuseUpscale) || node.data.stale || node.data.status !== 'completed' ||
        (!take?.inputFingerprint && !take?.generationFingerprint) ||
        // Reuse produces nothing new, so it cannot satisfy a larger batch.
        (node.data.batchCount ?? 1) > (take.batchCount ?? 1) || !assets?.length ||
        !['image', 'video'].includes(node.type) ||
        take.modelId !== node.data.model || (node.data.providerId && take.providerId !== node.data.providerId)) continue;
    try {
      const snapshot = await captureRunInputs(store, project, canvas, node, canAccessProject,
        undefined, reviewModel(node, models));
      const input = fingerprint(snapshot);
      const fingerprints = await takeFingerprints(store, projectId, input, assets, canAccessProject,
        generationFingerprint(snapshot));
      // A rename must not force regeneration, and neither may the resolved
      // model/provider automatic selection persisted after capture: retry
      // without them when they match the take (older takes only).
      let reusable = take.inputFingerprint === fingerprints.inputFingerprint ||
        take.generationFingerprint === fingerprints.generationFingerprint;
      const alt = !reusable && node.data.model && resolvedModelVariant(snapshot, node.data, take);
      if (alt) {
        const altPrints = await takeFingerprints(store, projectId, fingerprint(alt), assets,
          canAccessProject, generationFingerprint(alt));
        reusable = take.inputFingerprint === altPrints.inputFingerprint ||
          take.generationFingerprint === altPrints.generationFingerprint;
      }
      if (!reusable) continue;
      for (const ref of assets) {
        if (ref.kind !== 'image' && ref.kind !== 'video') throw new Error('Unexpected take output');
        const absPath = await resolveInputAsset(store, ref.sourceProjectId || projectId, ref.relativePath, canAccessProject);
        await assertValidMediaInputs([{ kind: ref.kind, absPath }]);
      }
      if (canReuseUpscale) rows[i].reusedUpscale = true;
      rows[i].state = 'reuse';
      verified.set(node.id, input);
    } catch {
      // A missing or damaged prior result must be regenerated.
    }
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  const pending = rows.filter(row => row.state !== 'reuse');
  const dependencies = withReferenceDependencies(canvas, project.entities);
  for (const row of pending) {
    for (const edge of dependencies.edges) {
      const downstream = edge.source === row.id && byId.get(edge.target);
      if (downstream && downstream.state === 'reuse') {
        downstream.state = downstream.reusedUpscale ? 'confirm' : 'run';
        delete downstream.reusedUpscale;
        verified.delete(downstream.id);
        pending.push(downstream);
      }
    }
  }
  // Only rerun nodes may supply future inputs. All other references have to exist now.
  const planned = new Set(pending.map(row => row.id));
  const inputs = [];
  for (const [i, node] of nodes.entries()) {
    if (recovering.has(node.id)) {
      inputs.push(['recover', recovering.get(node.id)]);
      continue;
    }
    const model = reviewModel(node, models);
    const reference = model && referenceProtocol(model.compatible?.protocol);
    if (reference && resolveCanvasVideoMode(canvas, node) !== 'reference-to-video') {
      throw new NodeValidationError(validationMessage('video_ref_role', 'en-US'), 'video_ref_role');
    }
    if (reference && unsupportedReferenceOptions(node.data)) {
      throw new NodeValidationError(validationMessage('video_ref_unsupported', 'en-US'), 'video_ref_unsupported');
    }
    if (reference && rows[i].state !== 'reuse' && !rows[i].aspectRatios) {
      const local = await localizeTemplateInputs(store, project, canvas, node, planned, canAccessProject);
      const refs = collectConsumedNodeMediaRefs(local, node, { entities: project.entities, plannedUpstreamNodeIds: planned });
      const { images, videos, audio, batched } = referencePlan(local, node, planned, project.entities, refs);
      if (batched) throw new NodeValidationError('Review one output per reference node.', 'video_ref_unsupported');
      const provider = (await providers.listProviders()).find(p => p.id === model.providerId);
      const key = provider && await providers.getAgentProviderApiKey(provider);
      if (!provider || !key) throw new NodeValidationError('Review one reference video and its provider.');
      const { referenceReview } = await import('../providers/reference-inputs.ts');
      rows[i].references = referenceReview(model, { ...provider, apiKey: key }, images, {
        videos, audio, links: node.data.referenceLinks ?? [],
      });
    } else if (rows[i].state === 'confirm' && node.type === 'video') {
      const local = await localizeTemplateInputs(store, project, canvas, node, planned, canAccessProject);
      const refs = collectConsumedNodeMediaRefs(local, node, { entities: project.entities, plannedUpstreamNodeIds: planned });
      // The consumed list may contain just the first video even with multiple connected inputs.
      const expected = node.data.model === fluxVideo ? 0 : 1;
      const media = canvasMediaInputs(node, getOrderedIncomingEntries(local, node.id), planned);
      if (canvas.edges.some(edge => edge.target === node.id && planned.has(edge.source)) ||
          refs.length !== expected || refs.some(ref => ref.kind !== 'video') ||
          (media.directVideoCount !== expected || media.directAudioCount || media.imageEntries.length)) {
        throw new NodeValidationError('Prepare one source video before upscaling.');
      }
      const source = refs.length ? await resolveInputAsset(store, refs[0].sourceProjectId || projectId,
        refs[0].relativePath, canAccessProject) : node.data.videoUpscaleUrl;
      rows[i].videoUpscale = await providers.reviewVideoUpscale(node.data, model, source);
    } else if (rows[i].state === 'confirm') {
      const { model, providerId, outscale, batchCount, mode, resolution } = node.data;
      const local = await localizeTemplateInputs(store, project, canvas, node, planned, canAccessProject);
      const refs = collectConsumedNodeMediaRefs(local, node, { entities: project.entities, plannedUpstreamNodeIds: planned });
      if (refs.length !== 1 || mode !== 'upscale' || resolution !== undefined || (batchCount ?? 1) !== 1 ||
          canvas.edges.some(edge => edge.target === node.id && planned.has(edge.source))) {
        throw new NodeValidationError('Prepare one source image before upscaling.');
      }
      const file = await resolveInputAsset(store, refs[0].sourceProjectId || projectId, refs[0].relativePath, canAccessProject);
      rows[i].upscale = await providers.reviewRunway([projectId, canvasId, node.id], file, model, providerId, outscale);
    }
    const input = verified.get(node.id) ?? fingerprint(await captureRunInputs(store, project, canvas, node, canAccessProject,
      planned, model));
    const alternatives = rows[i].choices.flatMap(choice => choice.model
      ? models.filter(m => m.id === choice.model && m.providerId === model?.providerId)
        .map(m => [m.id, m.supportedModes, m.capabilities])
      : []);
    inputs.push([input, model?.providerId, model?.id, model?.available, model?.supportedModes, model?.capabilities,
      model && models.includes(model), alternatives]);
  }
  return { rows, signature: digest([canvas.id, revision, scope, rows, inputs]) };
}

export function confirmRun(review: RunReview, confirmation: RunConfirmation, canvas: CanvasDocument,
  models: readonly ModelDescriptor[], project: ProjectMetadata) {
  const invalid = () => new NodeValidationError('画布、输入或可用规格已变化，请重新检查。 Recheck the canvas, inputs and available settings.');
  if (!confirmation || review.signature !== confirmation.signature || !confirmation.selections ||
      typeof confirmation.selections !== 'object' || Array.isArray(confirmation.selections)) throw invalid();
  const referenceReviews = new Map<string, ReferenceReview>();
  const upscales = new Map<string, UpscaleReview | VideoUpscaleReview>();
  const overrides = new Map<string, RunChoice>();
  const nodeIds: string[] = [];
  for (const row of review.rows) {
    if (row.state === 'reuse') continue;
    nodeIds.push(row.id);
    if (row.videoUpscale) upscales.set(row.id, row.videoUpscale);
    if (row.references) referenceReviews.set(row.id, row.references);
    if (row.upscale) {
      const retry = confirmation.retries?.[row.id];
      if ((retry !== undefined || !row.upscale.resume) && retry !== row.upscale.retry) throw invalid();
      upscales.set(row.id, { ...row.upscale, confirmedRetry: retry });
    }
    if (row.state !== 'blocked') continue;
    const index = confirmation.selections[row.id];
    if (!Object.hasOwn(confirmation.selections, row.id) || !Number.isInteger(index) || !row.choices[index]) throw invalid();
    overrides.set(row.id, row.choices[index]);
  }
  if (!nodeIds.length || (!referenceReviews.size && !upscales.size && !overrides.size && !review.rows.some(row => row.reusedUpscale)) || Object.keys(confirmation.selections).length !== overrides.size) throw invalid();
  const snapshot = { ...canvas, nodes: canvas.nodes.map(n => applyNodeOverrides(n, { ...overrides.get(n.id) })) };
  const recovering = workflowEditOrders(project, canvas.id, review.rows.length > 1 ? snapshot.nodes : []);
  const issue = validateCanvasWorkflowInputs(snapshot, nodeIds, 'zh-CN', project.entities, models, undefined, recovering);
  if (issue) throw new NodeValidationError(issue.message, issue.code);
  return { nodeIds, overrides, snapshot, upscales, referenceReviews };
}
