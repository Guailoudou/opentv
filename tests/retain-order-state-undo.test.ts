import assert from 'node:assert/strict';
import test from 'node:test';
import { retainOrderState } from '../server/workflows/node-status.ts';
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
    // Current clients mark history restores explicitly.
    assert.equal(retainOrderState(lookup, previous, true, true).data.stale, false);
  });
}
