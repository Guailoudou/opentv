import assert from 'node:assert/strict';
import test from 'node:test';
import { falseWarningProofCandidate, retainOrderState } from '../server/workflows/node-status.ts';
import type { CanvasNode } from '../shared/types.ts';

function take(id: string) {
  return {
    id,
    createdAt: '2026-12-29T00:00:00.000Z',
    prompt: id,
    outputAssets: [{ id: `asset-${id}`, kind: 'image' as const, name: `${id}.png`, relativePath: `${id}.png`, mimeType: 'image/png', createdAt: '2026-12-29T00:00:00.000Z' }],
  };
}

test('retainOrderState keeps recovered takes when undoing a selection change', () => {
  const t1 = take('t1');
  const t2 = take('t2');
  const recovered = take('t3');
  const previous = {
    label: 'Image',
    nodeType: 'image' as const,
    status: 'completed' as const,
    lastJobId: 'job-2',
    activeTakeIndex: 1,
    outputAssets: t2.outputAssets,
    takeHistory: [t1, t2, recovered],
  };
  const undoSnapshot: CanvasNode = {
    id: 'n1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: 'Image',
      nodeType: 'image',
      status: 'completed',
      lastJobId: 'job-2',
      activeTakeIndex: 0,
      outputAssets: t1.outputAssets,
      takeHistory: [t1, t2],
    },
  };
  const next = retainOrderState(undoSnapshot, previous, true);
  assert.deepEqual(next.data.takeHistory?.map(t => t.id), ['t1', 't2', 't3']);
  assert.equal(next.data.activeTakeIndex, 0);
  assert.deepEqual(next.data.outputAssets, t1.outputAssets);
});

test('retainOrderState preserves intentional empty takeHistory clears', () => {
  const t1 = take('t1');
  const previous = {
    label: 'Image',
    nodeType: 'image' as const,
    status: 'completed' as const,
    activeTakeIndex: 0,
    outputAssets: t1.outputAssets,
    takeHistory: [t1],
  };
  const cleared: CanvasNode = {
    id: 'n1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { label: 'Image', nodeType: 'image', status: 'idle', takeHistory: [] },
  };
  const next = retainOrderState(cleared, previous, true);
  assert.deepEqual(next.data.takeHistory, []);
});

for (const type of ['image', 'video'] as const) {
  test(`retainOrderState keeps the upstream warning when an older ${type} lookup leaves the settled save unchanged`, () => {
    const t1 = take('t1');
    const warning = { stale: true, staleReason: 'upstream changed', staleSince: '2026-01-01T00:00:00.000Z' };
    const previous = {
      label: 'Media', nodeType: type, status: 'completed' as const, lastJobId: 'job-1',
      prompt: 'changed', seed: 7, activeTakeIndex: 0, outputAssets: t1.outputAssets, takeHistory: [t1], ...warning,
    };
    const lookup: CanvasNode = {
      id: 'n1', type, position: { x: 0, y: 0 },
      data: { ...previous, stale: false, staleReason: undefined, staleSince: undefined },
    };
    assert.partialDeepStrictEqual(retainOrderState(lookup, previous, true).data, warning);
    // A legacy Undo reverts the prompt with the warning and still clears it.
    const undo: CanvasNode = { ...lookup, data: { ...lookup.data, prompt: 'original' } };
    assert.equal(retainOrderState(undo, previous, true).data.stale, false);
    // The same holds for every other generation setting, not just prompt/seed.
    for (const patch of [
      { aspectRatio: '16:9' as const }, { resolution: '2K' }, { negativePrompt: 'blurry' },
      { model: 'other' }, { durationSec: 5 }, { inputAssets: [] },
    ]) {
      const edited = { ...previous, ...patch };
      assert.equal(retainOrderState(lookup, edited, true).data.stale, false, JSON.stringify(patch));
    }
    // Current clients mark history restores explicitly.
    assert.equal(retainOrderState(lookup, previous, true, true).data.stale, false);
  });

  test(`retainOrderState lets a warning-only legacy ${type} Undo clear a false warning`, () => {
    const t1 = { ...take('t1'), prompt: 'original', aspectRatio: '16:9' as const };
    const warning = { stale: true, staleReason: 'Parameters changed', staleSince: '2026-01-01T00:00:00.000Z' };
    // Optimize then revert: inputs match the take again, only the warning
    // remains, and the Undo save is identical to an unchanged lookup.
    const previous = {
      label: 'Media', nodeType: type, status: 'completed' as const, lastJobId: 'job-1',
      prompt: 'original', aspectRatio: '16:9' as const, activeTakeIndex: 0,
      outputAssets: t1.outputAssets, takeHistory: [t1], ...warning,
    };
    const undo: CanvasNode = {
      id: 'n1', type, position: { x: 0, y: 0 },
      data: { ...previous, stale: false, staleReason: undefined, staleSince: undefined },
    };
    assert.equal(retainOrderState(undo, previous, true).data.stale, false);
    // A genuine edit the take can vouch against keeps its warning.
    const edited = { ...previous, aspectRatio: '9:16' as const };
    assert.partialDeepStrictEqual(retainOrderState(
      { ...undo, data: { ...undo.data, aspectRatio: '9:16' as const } }, edited, true).data, warning);
    // Inputs the take does not record cannot prove the warning false.
    const seeded = { ...previous, seed: 7 };
    assert.partialDeepStrictEqual(retainOrderState(
      { ...undo, data: { ...undo.data, seed: 7 } }, seeded, true).data, warning);
    // Upstream warnings are never cleared by the take-field shortcut, but
    // a fingerprint verdict settles them: restored upstream inputs clear
    // the warning, a genuine upstream change keeps it.
    const upstream = { ...previous, staleReason: 'Upstream "Source" updated' };
    assert.equal(retainOrderState(undo, upstream, true).data.stale, true);
    const upstreamProof = (verdict: boolean) => ({
      previousNodes: [undo], incomingNodes: [undo], previousEdges: [],
      falseWarningProofs: new Map([['n1', verdict]]),
    });
    assert.equal(retainOrderState(undo, upstream, true, false, upstreamProof(true)).data.stale, false);
    assert.equal(retainOrderState(undo, upstream, true, false, upstreamProof(false)).data.stale, true);
    // A changed model or provider is a real edit: an unchanged lookup after
    // it must not clear the warning just because the prompt matches.
    const modelled = {
      ...previous, model: 'other-model', providerId: 'other-provider',
      takeHistory: [{ ...t1, modelId: 'model-a', providerId: 'provider-a' }],
    };
    assert.partialDeepStrictEqual(retainOrderState(
      { ...undo, data: { ...undo.data, model: 'other-model', providerId: 'other-provider',
        takeHistory: modelled.takeHistory } }, modelled, true).data, warning);
    // The node's alias for the take's resolved model is not a change.
    const aliased = {
      ...previous, model: 'opendesign:nano-banana-3', providerId: 'opendesign-account',
      takeHistory: [{ ...t1, modelId: 'google/nano-banana-3/text-to-image', providerId: 'opendesign-account' }],
    };
    assert.equal(retainOrderState(
      { ...undo, data: { ...undo.data, model: aliased.model, providerId: aliased.providerId,
        takeHistory: aliased.takeHistory } }, aliased, true).data.stale, false);
    // Lookup evidence keeps the warning even when it looks false: a seed or
    // negative prompt cleared after generation leaves no trace in the take,
    // so a running/error/missing-take save must not drop a true warning.
    for (const patch of [
      { status: 'running' as const },
      { status: 'error' as const, errorMessage: 'lookup failed' },
    ]) {
      assert.partialDeepStrictEqual(retainOrderState(
        { ...undo, data: { ...undo.data, ...patch } }, previous, true).data, warning);
    }
    const appended = { ...previous, takeHistory: [t1, take('t2')] };
    assert.partialDeepStrictEqual(retainOrderState(undo, appended, true).data, warning);
    // A fingerprint-proven warning clears even for configured inputs, and a
    // fingerprint mismatch vetoes the shortcut (a cleared seed leaves no
    // trace in the take fields, so the warning only looks false).
    const proofContext = (verdict: boolean) => ({
      previousNodes: [undo], incomingNodes: [undo], previousEdges: [],
      falseWarningProofs: new Map([['n1', verdict]]),
    });
    assert.equal(retainOrderState(
      { ...undo, data: { ...undo.data, seed: 7 } }, seeded, true, false, proofContext(true)).data.stale, false);
    assert.partialDeepStrictEqual(retainOrderState(
      undo, previous, true, false, proofContext(false)).data, warning);
    // Warning-clearing saves with unchanged inputs are fingerprint
    // candidates; lookup evidence and missing fingerprints are not.
    const fingerprinted = { ...seeded, takeHistory: [{ ...t1, inputFingerprint: 'fp' }] };
    const candidateContext = { previousNodes: [undo], incomingNodes: [undo], previousEdges: [] };
    assert.equal(falseWarningProofCandidate(
      { ...undo, data: { ...undo.data, seed: 7, takeHistory: fingerprinted.takeHistory } },
      fingerprinted, true, false, candidateContext), true);
    assert.equal(falseWarningProofCandidate(undo, previous, true, false, candidateContext), false);
    assert.equal(falseWarningProofCandidate(
      { ...undo, data: { ...undo.data, seed: 7, status: 'running' as const,
        takeHistory: fingerprinted.takeHistory } },
      fingerprinted, true, false, candidateContext), false);
    // Upstream warnings and generation-only fingerprints are candidates too.
    const upstreamFingerprinted = { ...fingerprinted, staleReason: 'Upstream "Source" updated' };
    assert.equal(falseWarningProofCandidate(
      { ...undo, data: { ...undo.data, seed: 7, takeHistory: upstreamFingerprinted.takeHistory } },
      upstreamFingerprinted, true, false, candidateContext), true);
    const generationOnly = { ...seeded, takeHistory: [{ ...t1, generationFingerprint: 'fp' }] };
    assert.equal(falseWarningProofCandidate(
      { ...undo, data: { ...undo.data, seed: 7, takeHistory: generationOnly.takeHistory } },
      generationOnly, true, false, candidateContext), true);
  });

  test(`retainOrderState lets a legacy ${type} Undo of upstream or edge edits clear the warning`, () => {
    const t1 = take('t1');
    const warning = { stale: true, staleReason: 'upstream changed', staleSince: '2026-01-01T00:00:00.000Z' };
    const media: CanvasNode = {
      id: 'n1', type, position: { x: 0, y: 0 },
      data: {
        label: 'Media', nodeType: type, status: 'completed', lastJobId: 'job-1', prompt: 'shot',
        activeTakeIndex: 0, outputAssets: t1.outputAssets, takeHistory: [t1], ...warning,
      },
    };
    const source: CanvasNode = {
      id: 'text', type: 'text', position: { x: 0, y: 0 },
      data: { label: 'Source', nodeType: 'text', status: 'completed', prompt: 'changed', outputText: 'changed' },
    };
    const edge = { id: 'link', source: 'text', target: 'n1' };
    const lookup: CanvasNode = { ...media, data: { ...media.data, stale: false, staleReason: undefined, staleSince: undefined } };
    const context = (incomingNodes: CanvasNode[], incomingEdges = [edge]) => ({
      previousNodes: [media, source], incomingNodes, previousEdges: [edge], incomingEdges,
    });
    // Unchanged lookup with the upstream node and edge intact keeps it.
    assert.partialDeepStrictEqual(
      retainOrderState(lookup, media.data, true, false, context([lookup, source])).data, warning);
    // Undo of the upstream text edit clears it.
    const undoneSource = { ...source, data: { ...source.data, prompt: 'upstream', outputText: 'upstream' } };
    assert.equal(retainOrderState(lookup, media.data, true, false, context([lookup, undoneSource])).data.stale, false);
    // Undo that removes the connection clears it.
    assert.equal(retainOrderState(lookup, media.data, true, false, context([lookup, source], [])).data.stale, false);
    // Undo that drops the upstream node entirely clears it.
    assert.equal(retainOrderState(lookup, media.data, true, false, context([lookup], [])).data.stale, false);
    // An unrelated node's edit does not clear it.
    const unrelated: CanvasNode = {
      id: 'other', type: 'text', position: { x: 0, y: 0 },
      data: { label: 'Other', nodeType: 'text', status: 'idle', prompt: 'edited' },
    };
    const previousOther = { ...unrelated, data: { ...unrelated.data, prompt: 'before' } };
    assert.partialDeepStrictEqual(retainOrderState(lookup, media.data, true, false, {
      previousNodes: [media, source, previousOther],
      incomingNodes: [lookup, source, unrelated],
      previousEdges: [edge],
      incomingEdges: [edge],
    }).data, warning);
  });
}
