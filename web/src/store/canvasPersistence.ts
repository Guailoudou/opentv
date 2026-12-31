import type { StoreApi } from 'zustand';
import { STALE_TRIGGER_KEYS } from '@shared/canvas-graph';
import type { CanvasDocument } from '@shared/types';
import { api } from '../api/client';
import type { AppState } from './useAppStore';
import { captureDraft, draftMatches, draftScope, draftWriter, recoverDraft, type CanvasDraft, type DraftKey } from './canvasDrafts';
import { sameJson } from './sameJson';
import { canvasBase, canvasUpdate, originals, rememberCanvasBase } from './canvasBase';
import type { UnconfirmedWrite } from './writeCanvas';
import { replayHistory } from './reconcileCanvas';

declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

// Fields that feed a node's generation or identify its settled result.
// Position, label and batch count are deliberately absent: moving, renaming
// or re-batching a node does not change what its selected take was made from.
const RELEVANT_KEYS = [
  ...STALE_TRIGGER_KEYS,
  'imageBackground', 'imageScenarioId', 'fps', 'width', 'height', 'storyIdea',
  'keepClipAudio', 'burnSubtitles', 'editorTimeline', 'stage3d', 'speakerName',
  'adaptProduction', 'adaptDirection', 'adaptImageInput',
  'status', 'errorMessage', 'errorCode', 'lastJobId', 'activeTakeIndex',
] as const;

/**
 * Whether an interrupted Undo/Redo draft keeps its history-restore intent
 * after reconciliation against a newer remote revision. The intent is a
 * canvas-wide flag on the save, so it may only ride along when every node
 * whose warning the recovered draft clears still has the same warning and
 * the same relevant inputs (its own and its ancestors') remotely as in the
 * draft's base. A title change, a moved node or an unrelated added node
 * passes; a warning another editor introduced, or an upstream edit behind
 * it, fails and the server keeps that warning.
 */
export function reconciledHistoryRestore(
  draft: CanvasDraft, remote: CanvasDocument, merged: CanvasDocument,
): boolean {
  const base = draft.base;
  if (!base || !draft.historyRestore) return false;
  if (!sameJson(base.consistencyLock, remote.consistencyLock)) return false;
  const baseById = new Map(base.nodes.map(node => [node.id, node]));
  const remoteById = new Map(remote.nodes.map(node => [node.id, node]));
  const draftById = new Map(draft.canvas.nodes.map(node => [node.id, node]));
  const clearing = merged.nodes.filter(node => remoteById.get(node.id)?.data.stale && !node.data.stale);
  if (!clearing.length) return false;
  const sourcesByTarget = new Map<string, Set<string>>();
  // Draft/merged edges count too: an Undo can restore a connection that
  // neither base nor remote has, and its source must still be checked.
  for (const edge of [...base.edges, ...remote.edges, ...draft.canvas.edges, ...merged.edges]) {
    const sources = sourcesByTarget.get(edge.target) ?? new Set<string>();
    sources.add(edge.source);
    sourcesByTarget.set(edge.target, sources);
  }
  const edgeTuples = (edges: CanvasDocument['edges'], targets: Set<string>) => edges
    .filter(edge => targets.has(edge.target))
    .map(edge => [edge.source, edge.target, edge.sourceHandle ?? '', edge.targetHandle ?? ''].join('\0'))
    .sort();
  for (const node of clearing) {
    const baseNode = baseById.get(node.id);
    const remoteNode = remoteById.get(node.id)!;
    const draftNode = draftById.get(node.id);
    if (!baseNode?.data.stale || !draftNode || draftNode.data.stale) return false;
    if (baseNode.data.staleReason !== remoteNode.data.staleReason ||
        baseNode.data.staleSince !== remoteNode.data.staleSince) return false;
    const ids = new Set([node.id]);
    const queue = [node.id];
    while (queue.length) {
      for (const source of sourcesByTarget.get(queue.pop()!) ?? []) {
        if (!ids.has(source)) {
          ids.add(source);
          queue.push(source);
        }
      }
    }
    if (!sameJson(edgeTuples(base.edges, ids), edgeTuples(remote.edges, ids))) return false;
    for (const id of ids) {
      const before = baseById.get(id);
      const latest = remoteById.get(id);
      if (!before || !latest || before.type !== latest.type) return false;
      if (RELEVANT_KEYS.some(key => !sameJson(before.data[key], latest.data[key]))) return false;
      const selected = (data: CanvasDocument['nodes'][number]['data']) =>
        data.takeHistory?.at(data.activeTakeIndex ?? -1)?.id;
      if (selected(before.data) !== selected(latest.data)) return false;
    }
  }
  return true;
}

interface Context {
  get: StoreApi<AppState>['getState'];
  set: StoreApi<AppState>['setState'];
  signal: AbortSignal;
  canvasSaves: AppState['canvasSaves'];
  clientSaveId: string;
  deletingCanvases: Set<string>;
  acknowledged: WeakMap<CanvasDocument, CanvasDocument>;
  hosted: boolean;
  canvasKey: (projectId: string, canvasId: string) => string;
}

// Autosave and the run's explicit flush can both finish during lazy
// validation. Only follow our own PUT responses, never edits or SSE updates.
export function matchesSavedCanvas(
  acknowledged: Context['acknowledged'], doc: CanvasDocument, current?: CanvasDocument,
) {
  if (!current) return false;
  while (doc !== current) {
    const saved = acknowledged.get(doc);
    if (!saved || saved === doc) return false;
    doc = saved;
  }
  return true;
}

export function canvasPersistence({
  get, set, signal, canvasSaves, clientSaveId, deletingCanvases, acknowledged, hosted, canvasKey,
}: Context): Pick<AppState, 'saveCanvas' | 'saveActiveCanvas' | 'restoreCanvasDraft'> {
  const queued = new Map<string, CanvasDocument>();
  // A later edit may replace the queued snapshot before Undo/Redo reaches disk.
  const historyRestores = new Map<string, CanvasDocument>();
  const slots = new WeakMap<CanvasDocument, DraftKey>();
  // A PUT may already be on disk even if its response never arrives. Until
  // the ACK, a subsequent edit cannot safely be diffed against the old base.
  // Omit it so a revision change requires the explicit replacement prompt.
  const unacknowledged = new Map<string, UnconfirmedWrite[]>();
  let warned = false;
  function warnDraft() {
    if (warned || signal.aborted) return;
    warned = true;
    void import('../i18n').then(({ getTranslations }) => {
      if (!signal.aborted) get().pushToast(getTranslations(get().locale).canvasDraft.unavailable, 'error');
    }).catch(() => {
      if (!signal.aborted) console.warn('Canvas draft warning unavailable');
    });
  }

  function persist(doc: CanvasDocument, slot: DraftKey, historyRestore?: boolean) {
    slots.set(doc, slot);
    const state = get();
    const key = canvasKey(doc.projectId, doc.id);
    return captureDraft(slot, {
      canvas: doc, base: unacknowledged.has(key) ? undefined : canvasBase(doc),
      past: state.historyPast[key] ?? [], future: state.historyFuture[key] ?? [],
      // An interrupted Undo/Redo must still save as a history restore after
      // draft recovery, or the server cannot tell it from a lookup save.
      ...(historyRestore && { historyRestore }),
    }, warnDraft);
  }

  function rebase(current: CanvasDocument, next: CanvasDocument) {
    queued.set(canvasKey(current.projectId, current.id), next);
    // An ACK can make an apparent no-op (e.g. add then undo) a real edit.
    // Advance its durable base too, keeping the enqueue-time account.
    if (mounted) return;
    const slot = slots.get(current);
    if (slot) persist(next, slot, historyRestores.has(canvasKey(current.projectId, current.id)));
  }

  return {
    restoreCanvasDraft: (draftKey, draft, expected, confirmGroupConflict) => {
      if (mounted) return false;
      const state = get();
      const key = canvasKey(expected.projectId, expected.id);
      const scope = draftScope(state.accountStatus);
      const root = state.getActiveProject()?.rootDir;
      if (signal.aborted || hosted || state.getActiveCanvas() !== expected || canvasSaves.hasUnsavedChanges(key) ||
          deletingCanvases.has(key) || !draftMatches(draftKey, scope, root, expected) ||
          !draftMatches(draftKey, scope, root, draft.canvas)) return false;
      const recovered = recoverDraft(draft, expected);
      if ('groupConflict' in recovered && recovered.groupConflict && !confirmGroupConflict?.()) return false;
      const { canvas, past, future } = recovered;
      rememberCanvasBase(expected, canvas);
      set({
        canvases: { ...state.canvases, [key]: canvas },
        reconcileRecovery: replayHistory,
        historyPast: { ...state.historyPast, [key]: past },
        historyFuture: { ...state.historyFuture, [key]: future },
        canUndo: past.length > 0, canRedo: future.length > 0,
        groupSelection: false, selectedNodeIds: [], selectedNodeId: null, selectedEdgeIds: [],
      });
      // An unreconciled draft (same revision) keeps its Undo/Redo intent.
      // A reconciled merge keeps it only when the cleared warnings and
      // their relevant inputs are unchanged remotely, so unrelated remote
      // edits do not resurrect a false warning while warnings other
      // editors raised in the meantime survive.
      void get().saveCanvas(expected.projectId, expected.id, false,
        draft.historyRestore && (draft.canvas.revision === expected.revision ||
          reconciledHistoryRestore(draft, expected, canvas)));
      return true;
    },

    saveActiveCanvas: async (immediate = false) => {
      const { activeProjectId, activeCanvasId } = get();
      if (activeProjectId && activeCanvasId) await get().saveCanvas(activeProjectId, activeCanvasId, immediate);
    },

    saveCanvas: async (activeProjectId, activeCanvasId, immediate = false, historyRestore) => {
      const key = canvasKey(activeProjectId, activeCanvasId);
      const doc = get().canvases[key];
      if (signal.aborted || !doc || deletingCanvases.has(key)) return;
      // A run can flush the exact immutable snapshot already being autosaved.
      // Re-enqueuing it would try to write the old revision after its own ACK.
      if (immediate && queued.get(key) === doc) {
        await canvasSaves.flush(key, { resetFailures: true });
        return;
      }
      let retireDraft: ReturnType<typeof persist>;
      if (!mounted && !hosted) {
        const { accountStatus, bootstrapped, startupDraftScope, projects } = get();
        const scope = accountStatus || bootstrapped ? draftScope(accountStatus) : startupDraftScope;
        const root = scope && projects.find(project => project.id === activeProjectId)?.rootDir;
        try {
          if (scope && root && doc.projectId === activeProjectId && doc.id === activeCanvasId) {
            // A pending Undo/Redo intent covers the combined draft: an edit
            // coalesced into the same save (e.g. a label change before the
            // queue drains) must not drop it, matching the queued write.
            retireDraft = persist(doc, [scope, root, activeProjectId, activeCanvasId, draftWriter()],
              historyRestore || historyRestores.has(key));
          } else warnDraft();
        } catch {
          // Insecure contexts may lack crypto.randomUUID. The ordinary save
          // and leave guard must work independently of local backup support.
          warnDraft();
        }
      }
      queued.set(key, doc);
      if (historyRestore) historyRestores.set(key, doc);
      canvasSaves.enqueue(key, async () => {
        const restore = historyRestores.get(key);
        async function write(canvas: CanvasDocument) {
          const saved = await api.saveCanvas(activeProjectId, canvas, clientSaveId, restore ? true : undefined);
          // An older ACK must not consume a newer Undo/Redo.
          if (restore && historyRestores.get(key) === restore) historyRestores.delete(key);
          if (get().canvases[key] !== canvas) return saved;
          originals.set(saved, saved);
          // A rebase can replace the queued snapshot without replacing its write closure.
          acknowledged.set(canvas, saved);
          set(state => canvasUpdate(state, key, saved));
        }
        // Start the PUT synchronously so a subsequent edit cannot retarget
        // this flush. Only response handling waits for the mounted chunk.
        // A non-persistent UI update (such as upload progress) may have
        // replaced the visible snapshot. Send only the queued edit. If the
        // document itself was replaced, retain the pending edit and draft.
        const sent = queued.get(key)!;
        const current = get().canvases[key];
        if (current !== sent) {
          const base = canvasBase(sent);
          // A fresh copy of an already committed snapshot needs no retry.
          const snapshot = JSON.stringify(sent);
          if (JSON.stringify(base) === snapshot && JSON.stringify(current) === snapshot &&
              !unacknowledged.get(key)?.some(edit => edit.canvas !== sent)) return;
          if (!base || canvasBase(current) !== base) throw new Error();
        }
        const attempts = unacknowledged.get(key) ?? [];
        unacknowledged.set(key, attempts);
        let response;
        // A lost group write may have been reverted to its starting revision.
        // Read before retrying it, even when a PUT would not return 409.
        if (attempts.length < 5 && !attempts.some(edit => edit.groupsChanged)) {
          try {
            const saved = await write(sent);
            if (!saved) return;
            response = { saved };
          } catch (error) {
            response = { error };
          }
        }
        const { finishCanvasWrite } = await import('./writeCanvas');
        await finishCanvasWrite({
          write, get, set, key, unacknowledged, rebase, originals, queued, canvasUpdate,
        }, sent, response);
      }, retireDraft, () => {
        queued.delete(key);
        historyRestores.delete(key);
        unacknowledged.delete(key);
      });
      if (immediate) await canvasSaves.flush(key);
    },
  };
}
