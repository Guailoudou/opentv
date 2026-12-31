import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNodeData, ModelDescriptor } from '../shared/types.ts';
import { captureRunInputs, fingerprint, generationFingerprint, reviewRun, takeFingerprints } from '../server/workflows/run-review.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  test(kind + ' old editor cannot write lookup state over a ' + (complete ? 'complete' : 'partial') + ' selection', async t => {
    const f = await replacement(t, kind, 4, complete);
    const { args, before, store, studio, state } = f;
    const [id, cid, nodeId] = args;
    const url = f.url.split('/nodes/')[0];
    const read = () => store.getCanvas(id, cid);
    const put = (canvas: CanvasDocument, patch: Partial<CanvasNodeData>) => {
      const node = canvas.nodes[0];
      return f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: canvas.revision, nodes: [{ ...node, data: { ...node.data, ...patch } }] }) });
    };
    const keys = f.keys();
    const warning = { stale: true, staleReason: 'upstream changed', staleSince: '2026-01-01T00:00:00.000Z' };
    const cleared = { stale: false, staleReason: undefined, staleSince: undefined };
    assert.equal((await put(await read(), warning)).status, 200);
    const original = await read();
    assert.partialDeepStrictEqual(original.nodes[0].data, warning);
    const lookup = structuredClone(original.nodes);
    Object.assign(lookup[0].data, cleared, { status: 'running', prompt: 'unrelated edit' });
    assert.partialDeepStrictEqual((await f.reopen().mergeClientCanvasNodes(original, lookup))[0].data, warning);
    // A legacy save can match the selected prompt without undoing the upstream change.
    const reverted = structuredClone(original.nodes);
    Object.assign(reverted[0].data, cleared, { status: 'error', errorMessage: 'lookup failed',
      prompt: before.takeHistory!.at(before.activeTakeIndex ?? -1)!.prompt });
    const changed = structuredClone(original);
    changed.nodes[0].data.prompt = 'changed';
    assert.partialDeepStrictEqual((await f.reopen().mergeClientCanvasNodes(changed, reverted))[0].data, warning);
    assert.equal((await f.reopen().mergeClientCanvasNodes(changed, reverted, true))[0].data.stale, false);

    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    useAppStore.setState({
      activeProjectId: id, activeCanvasId: cid, canvases: { [id + ':' + cid]: original },
      projects: [await store.getProject(id)], accountStatus: await studio.providers.getAccountStatus(),
      refreshProjectAssets: async () => {}, refreshProjects: async () => {}, pushToast: () => {},
    });
    const editor = useAppStore.getState();
    const send = globalThis.fetch;
    const saves: CanvasDocument[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (input === url && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        assert.ok(!('historyRestore' in body));
        saves.push(body);
      }
      return typeof input === 'string' && input.startsWith('/api/') ? f.app.request(input, init) : send(input, init);
    });
    const gate = Promise.withResolvers<void>();
    let polling = false;
    state.beforePoll = () => { polling = true; return gate.promise; };
    const recovery = kind === 'image' ? editor.runNode(nodeId, undefined, undefined, await f.choose('recover'))
      : editor.recoverVideoOrder(f.orderId);
    try {
      await t.waitFor(() => assert.ok(polling), { timeout: 5000 });
      // Explicit recovery leaves the warning intact. An older optimistic run can
      // also be captured by the next edit while the order is being checked.
      await editor.saveActiveCanvas(true);
      assert.partialDeepStrictEqual(saves.at(-1)!.nodes[0].data, warning);
      const status = kind === 'video' ? 'queued' : 'running';
      editor.updateNode(nodeId, { ...cleared, status, errorMessage: undefined, errorCode: undefined }, false);
      editor.updateNode(nodeId, { prompt: 'changed' });
      assert.ok(await canvasSaves.flushAll());
      assert.partialDeepStrictEqual(saves.at(-1)!.nodes[0].data, { status, stale: false });
      assert.partialDeepStrictEqual(await f.selection(), { ...warning, status: before.status });
      assert.equal((await f.selection()).errorMessage, before.errorMessage);
    } finally {
      gate.resolve();
      await recovery;
    }
    const old = { ...cleared, status: complete ? 'error' : 'completed', errorMessage: complete ? 'lookup failed' : undefined } as const;
    assert.equal((await put(original, old)).status, 409);
    const latest = await read();
    assert.partialDeepStrictEqual(latest.nodes[0].data, warning);
    // An older client's lookup can also leave the settled status, errors and
    // complete take history unchanged while clearing the warning.
    assert.equal((await put(latest, cleared)).status, 200);
    assert.partialDeepStrictEqual(await f.selection(), warning);
    assert.deepEqual(f.keys(), keys);
    // A late save may have the same settled status but lack the appended take.
    assert.equal((await put(await read(), { ...cleared, takeHistory: before.takeHistory })).status, 200);
    const saved = await f.selection();
    assert.partialDeepStrictEqual(saved, warning);
    assert.equal(saved.status, before.status);
    assert.equal(saved.errorMessage, before.errorMessage);
    assert.equal(saved.prompt, 'changed');
    assert.deepEqual(saved.outputAssets, before.outputAssets);
    assert.equal(saved.takeHistory?.at(-1)?.id, f.takeId);
    assert.deepEqual(f.keys(), keys);
    const incoming = structuredClone(latest.nodes);
    Object.assign(incoming[0].data, old);
    assert.equal((await f.reopen().mergeClientCanvasNodes(latest, incoming))[0].data.status, before.status);
    const off = new WorkflowExecutor(new ProjectStore(f.root, {}, {}), createWorkflowProviderAdapter(studio.providers));
    assert.equal((await off.mergeClientCanvasNodes(latest, incoming))[0].data.status, old.status);
    // A different selection is an actual undo, not a status-only write.
    const first = before.takeHistory![0];
    Object.assign(incoming[0].data, { activeTakeIndex: 0, outputAssets: first.outputAssets });
    assert.equal((await f.reopen().mergeClientCanvasNodes(latest, incoming))[0].data.status, old.status);

    if (complete) {
      const run = await f.submit();
      assert.equal(run.status, 200, await run.text());
      assert.equal(f.keys().length, keys.length + 4);
      const regenerated = await f.selection();
      assert.equal(regenerated.stale, false);
      assert.equal(regenerated.staleReason, undefined);
      assert.equal(regenerated.staleSince, undefined);
    }
  });
}

for (const kind of ['image', 'video'] as const) {
  for (const [scenario, connected, localPrompt, edit, client] of [
    ['old editor prompt', false, 'original', 'prompt', 'legacy'],
    ['old editor seed', false, 'original', 'seed', 'legacy'],
    ['old editor aspect ratio', false, 'original', 'aspectRatio', 'legacy'],
    ['old editor resolution', false, 'original', 'resolution', 'legacy'],
    ['old editor negative prompt', false, 'original', 'negativePrompt', 'legacy'],
    ['old editor upstream text', true, 'original', 'text', 'legacy'],
    ['interrupted prompt', false, 'original', 'prompt', 'draft'],
    ['old editor warning-only', false, 'original', 'warningOnly', 'legacy'],
    ['old editor connected warning-only', true, 'original', 'warningOnly', 'legacy'],
    ['old editor seeded warning-only', false, 'original', 'warningOnlySeeded', 'legacy'],
    ['old editor negative warning-only', false, 'original', 'warningOnlyNegative', 'legacy'],
    ['interrupted warning-only', false, 'original', 'warningOnly', 'draft'],
    ['prompt', false, 'original', 'prompt'],
    ['seed', false, 'original', 'seed'],
    ['connected prompt', true, 'original', 'prompt'],
    ['upstream text', true, 'original', 'text'],
    ['empty prompt', true, '', 'prompt'],
    ['missing prompt', true, undefined, 'prompt'],
    ['upstream text with empty prompt', true, '', 'text'],
    ['upstream text with missing prompt', true, undefined, 'text'],
  ] as const) test(kind + ' ' + scenario + ' undo restores a current take across saves and Run Stale Nodes', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    if (connected) {
      const { nodes } = await read();
      if (localPrompt === undefined) delete nodes[0].data.prompt;
      else nodes[0].data.prompt = localPrompt;
      nodes.push({ id: 'text', type: 'text', position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' } });
      await f.store.updateCanvas(projectId, canvasId, { nodes, edges: [{ id: 'link', source: 'text', target: nodeId }] });
    }
    if (edit === 'warningOnlySeeded' || edit === 'warningOnlyNegative') {
      // Configured before generation, so the take was produced with it and
      // only the fingerprint can vouch for it after a warning-only Undo.
      const { nodes } = await read();
      if (edit === 'warningOnlySeeded') nodes[0].data.seed = 7;
      else nodes[0].data.negativePrompt = 'blurry';
      await f.store.updateCanvas(projectId, canvasId, { nodes });
    }
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    assert.equal(f.keys().length, 1);
    assert.equal(original.nodes[0].data.takeHistory?.length, 1);

    if (connected) assert.match(original.nodes[0].data.takeHistory![0].prompt!, /upstream/);
    const { useAppStore, canvasSaves, api, server } = await loadCanvasStore(t);
    const legacy = client === 'legacy';
    if (legacy) {
      // Main sends the same canvas PUT, but its saveCanvas takes only three arguments.
      const save = api.saveCanvas;
      api.saveCanvas = (id: string, canvas: CanvasDocument, clientSaveId: string) => save(id, canvas, clientSaveId);
    }
    const headers = { 'content-type': 'application/json' };
    const send = globalThis.fetch;
    const saves: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (input !== url) return send(input, init);
      const result = await f.app.request(url, init);
      assert.equal(result.status, 200);
      saves.push(JSON.parse(String(init?.body)).historyRestore);
      return result;
    });
    const key = projectId + ':' + canvasId;
    useAppStore.setState({
      activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
      pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
        assert.equal(result.status, 200, await result.text());
      },
    });
    const state = useAppStore.getState();
    const target = edit === 'text' ? 1 : 0;
    const patch = edit === 'seed' ? { seed: 42 }
      : edit === 'aspectRatio' ? { aspectRatio: '16:9' as const }
      : edit === 'resolution' ? { resolution: '2K' }
      : edit === 'negativePrompt' ? { negativePrompt: 'blurry' }
      : { prompt: 'changed' };
    state.updateNode(original.nodes[target].id, patch, true, true);
    assert.ok(await canvasSaves.flushAll());
    let edited = await read();
    assert.partialDeepStrictEqual(edited.nodes[target].data, patch);
    assert.equal(edited.nodes[0].data.stale, true);
    if (edit.startsWith('warningOnly')) {
      // Optimize, then revert to the generated prompt without a history
      // entry: the saved inputs match the take again, only the warning is
      // left, and Undo restores the pre-optimize snapshot.
      state.updateNode(nodeId, { prompt: 'original' }, true, false);
      assert.ok(await canvasSaves.flushAll());
      edited = await read();
      assert.equal(edited.nodes[0].data.prompt, 'original');
      assert.equal(edited.nodes[0].data.stale, true);
    }
    if (client === 'draft') {
      // Reopen after Undo updated the local graph but before its PUT.
      const { encodeDraft, decodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
      const draftKey = ['local', f.project.rootDir, projectId, canvasId, 'writer'];
      useAppStore.setState({ saveCanvas: async () => {} });
      state.undo();
      const { historyPast, historyFuture } = useAppStore.getState();
      const payload = encodeDraft(state.getActiveCanvas(), historyPast[key], historyFuture[key], edited, true);
      useAppStore.setState({
        saveCanvas: state.saveCanvas, accountStatus: { signedIn: false }, projects: [f.project], canvases: { [key]: edited },
      });
      assert.ok(state.restoreCanvasDraft(draftKey, decodeDraft(draftKey, payload), edited));
    } else state.undo();
    assert.ok(await canvasSaves.flushAll());
    const restored = await read();
    useAppStore.setState({ canvases: { [key]: restored } });
    await state.runStaleNodes();
    const { prompt, stale, staleReason, staleSince, takeHistory } = restored.nodes[0].data;
    assert.equal(prompt, localPrompt);
    for (const key of Object.keys(patch)) {
      assert.deepEqual(restored.nodes[target].data[key], original.nodes[target].data[key]);
    }
    assert.equal(restored.nodes[0].data.seed, original.nodes[0].data.seed);
    if (connected) assert.equal(restored.nodes[1].data.prompt, 'upstream');
    assert.deepEqual(takeHistory, original.nodes[0].data.takeHistory);
    assert.deepEqual({ stale, staleReason, staleSince, requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
      { stale: false, staleReason: undefined, staleSince: undefined, requests: 1, takes: 1 });

    state.redo();
    assert.ok(await canvasSaves.flushAll());
    const redone = await read();
    // Redoing a warning-only Undo restores the warning on the reverted
    // prompt; other scenarios redo the edit itself.
    assert.partialDeepStrictEqual(redone.nodes[target].data,
      edit.startsWith('warningOnly') ? { prompt: 'original' } : patch);
    assert.partialDeepStrictEqual(redone.nodes[0].data, { stale: true,
      staleReason: edited.nodes[0].data.staleReason, staleSince: edited.nodes[0].data.staleSince });
    assert.equal(f.keys().length, 1);
    assert.equal(redone.nodes[0].data.takeHistory?.length, 1);
    assert.ok(!('historyRestore' in restored) && !('historyRestore' in redone));
    await state.saveActiveCanvas(true);
    assert.deepEqual(saves, [
      undefined,
      ...(edit.startsWith('warningOnly') ? [undefined] : []),
      legacy ? undefined : true,
      legacy ? undefined : true,
      undefined,
    ]);
  });
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' interrupted Undo coalesced with a label edit keeps its history intent in the combined draft', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const { nodes } = await read();
    nodes[0].data.seed = 7;
    nodes.push({ id: 'text', type: 'text', position: { x: 0, y: 0 },
      data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' } });
    await f.store.updateCanvas(projectId, canvasId, { nodes, edges: [{ id: 'link', source: 'text', target: nodeId }] });
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    assert.equal(f.keys().length, 1);

    const { useAppStore, canvasSaves, server } = await loadCanvasStore(t);
    const { decodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
    // Desktop draft bridge capturing every payload the renderer persists.
    const drafts: Array<{ key: string[]; payload: string }> = [];
    (globalThis.window as unknown as Record<string, unknown>).__OPENTV_DESKTOP__ = {
      canvasDrafts: async ({ action, key, payload }: { action: string; key: string[]; payload?: string }) => {
        if (action === 'put' && payload) drafts.push({ key, payload });
        return {};
      },
    };
    const headers = { 'content-type': 'application/json' };
    const send = globalThis.fetch;
    const saves: unknown[] = [];
    let failSaves = false;
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (input !== url) return send(input, init);
      if (failSaves) return new Response('interrupted', { status: 500 });
      const result = await f.app.request(url, init);
      assert.equal(result.status, 200);
      saves.push(JSON.parse(String(init?.body)).historyRestore);
      return result;
    });
    const key = projectId + ':' + canvasId;
    useAppStore.setState({
      activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
      accountStatus: { signedIn: false }, projects: [f.project], pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
        assert.equal(result.status, 200, await result.text());
      },
    });
    const state = useAppStore.getState();
    // Optimize, then revert without a history entry: only the warning is
    // left, on a connected, seeded node the take fields cannot vouch for.
    state.updateNode(nodeId, { prompt: 'changed' }, true, true);
    assert.ok(await canvasSaves.flushAll());
    state.updateNode(nodeId, { prompt: 'original' }, true, false);
    assert.ok(await canvasSaves.flushAll());
    const edited = await read();
    assert.equal(edited.nodes[0].data.stale, true);

    // Undo, then edit the label before the save queue drains, and interrupt
    // the save: the combined draft is all a fresh session recovers.
    failSaves = true;
    drafts.length = 0;
    state.undo();
    state.updateNode(nodeId, { label: 'Renamed' });
    await t.waitFor(() => assert.ok(drafts.some(draft => draft.payload.includes('Renamed'))), { timeout: 5000 });
    const combined = drafts.filter(draft => draft.payload.includes('Renamed')).at(-1)!;
    const draft = decodeDraft(combined.key, combined.payload);
    assert.equal(draft.historyRestore, true);
    assert.equal(draft.canvas.nodes[0].data.label, 'Renamed');
    // Abandon the interrupted queue; recovery must rely on the draft alone.
    await canvasSaves.canLeave(() => true);
    failSaves = false;
    saves.length = 0;
    useAppStore.setState({ canvases: { [key]: edited } });
    assert.ok(state.restoreCanvasDraft(combined.key, draft, edited));
    assert.ok(await canvasSaves.flushAll());
    const restored = await read();
    assert.deepEqual(saves, [true]);
    assert.equal(restored.nodes[0].data.label, 'Renamed');
    assert.deepEqual(
      { stale: restored.nodes[0].data.stale, takes: restored.nodes[0].data.takeHistory?.length },
      { stale: false, takes: 1 });
    useAppStore.setState({ canvases: { [key]: restored } });
    await state.runStaleNodes();
    assert.equal(f.keys().length, 1);
    assert.equal((await read()).nodes[0].data.takeHistory?.length, 1);
  });
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' unchanged lookup cannot clear the warning after a configured setting is cleared', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const { nodes } = await read();
    nodes[0].data.seed = 7;
    nodes[0].data.negativePrompt = 'blurry';
    await f.store.updateCanvas(projectId, canvasId, { nodes });
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    assert.equal(original.nodes[0].data.takeHistory?.length, 1);
    const warning = { stale: true, staleReason: 'Parameters changed', staleSince: '2026-01-01T00:00:00.000Z' };
    // Clearing both settings is a real edit whose warning must survive an
    // older client's unchanged lookup, even though the take fields alone
    // can no longer tell the settings were ever set.
    const cleared = structuredClone(original.nodes);
    delete cleared[0].data.seed;
    delete cleared[0].data.negativePrompt;
    Object.assign(cleared[0].data, warning);
    await f.store.updateCanvas(projectId, canvasId, { nodes: cleared });
    const edited = await read();
    const lookup = structuredClone(edited.nodes);
    Object.assign(lookup[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
    const saved = await f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: edited.revision, nodes: lookup, edges: edited.edges }) });
    assert.equal(saved.status, 200, await saved.text());
    assert.partialDeepStrictEqual((await read()).nodes[0].data, warning);
    assert.equal(f.keys().length, 1);
  });
}

test('history intent survives coalescing and a conflict retry, then stops at its own acknowledgement', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  const node = { id: 'shot', type: 'image', position: { x: 0, y: 0 }, data: { prompt: 'original' } };
  const canvas = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [node], edges: [] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas } });
  const state = useAppStore.getState();
  api.saveCanvas = async (_: string, doc: CanvasDocument) => ({ ...doc, revision: 'edited' });
  state.updateNode('shot', { prompt: 'edit' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const remote = { ...state.getActiveCanvas(), name: 'Remote', revision: 'two' };
  api.getCanvas = async () => remote;
  const saves: (boolean | undefined)[] = [];
  api.saveCanvas = async (_: string, doc: CanvasDocument, _client: string, historyRestore?: boolean) => {
    saves.push(historyRestore);
    if (doc.revision === 'edited') throw new ApiError('conflict', 409);
    if (doc.revision === 'two') state.updateNode('shot', { label: 'after dispatch' });
    return { ...doc, revision: 'three' };
  };
  state.undo();
  state.updateNode('shot', { label: 'coalesced' });
  assert.ok(await canvasSaves.flushAll());
  assert.deepEqual(saves, [true, true, undefined]);
  assert.equal(state.getActiveCanvas().name, 'Remote');
  assert.partialDeepStrictEqual(state.getActiveCanvas().nodes[0].data, { prompt: 'original', label: 'after dispatch' });
});

for (const slot of [1, 4]) for (const complete of [true, false]) {
  test('Jobs preserves an implicit ' + (complete ? 'complete' : 'partial') + ' video selection at slot ' + slot, async t => {
    const f = await replacement(t, 'video', slot, complete);
    const [id, cid] = f.args;
    const { nodes } = await f.store.getCanvas(id, cid);
    delete nodes[0].data.activeTakeIndex;
    await f.store.updateCanvas(id, cid, { nodes });
    const keys = f.keys();
    const order = async () => (await f.store.getProject(id)).videoOrders!.find(item => item.id === f.orderId)!;
    const { taskId } = await order();
    const result = await f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
    assert.equal(result.status, 200, await result.text());
    const latest = await f.store.getCanvas(id, cid);
    // Undo sends the pre-recovery snapshot with the current revision.
    const save = await f.app.request(f.url.split('/nodes/')[0], { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: latest.revision, nodes }) });
    assert.equal(save.status, 200, await save.text());
    const saved = await f.selection();
    assert.equal(saved.takeHistory?.at(-1)?.id, f.takeId);
    const index = f.before.takeHistory!.length;
    for (const data of [latest.nodes[0].data, saved]) {
      assert.equal(data.activeTakeIndex, index - 1);
      assert.deepEqual(data.outputAssets, f.before.outputAssets);
      assert.equal(data.status, f.before.status);
    }
    const { node } = await f.reopen().selectNodeTake(...f.args, index);
    assert.deepEqual(node.data.outputAssets, saved.takeHistory![index].outputAssets);
    const receipt = await order();
    assert.equal(receipt.taskId, taskId);
    assert.equal(receipt.status, 'saved');
    assert.deepEqual(f.keys(), keys);
  });
}

// A legacy client sends the same canvas PUT, but its saveCanvas takes only
// three arguments, so it never marks a history restore.
async function legacyClient(t: Parameters<typeof loadCanvasStore>[0],
  f: Awaited<ReturnType<typeof setup>>, original: CanvasDocument) {
  const [projectId, canvasId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const { useAppStore, canvasSaves, api, server } = await loadCanvasStore(t);
  const save = api.saveCanvas;
  api.saveCanvas = (id: string, canvas: CanvasDocument, clientSaveId: string) => save(id, canvas, clientSaveId);
  const headers = { 'content-type': 'application/json' };
  const send = globalThis.fetch;
  const saves: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input !== url) return send(input, init);
    const result = await f.app.request(url, init);
    assert.equal(result.status, 200);
    saves.push(JSON.parse(String(init?.body)).historyRestore);
    return result;
  });
  const key = projectId + ':' + canvasId;
  useAppStore.setState({
    activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
    pushToast: () => {},
    runWorkflow: async (scope: { nodeIds: string[] }) => {
      const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
      assert.equal(result.status, 200, await result.text());
    },
  });
  return { state: useAppStore.getState(), useAppStore, canvasSaves, server, saves, key, url };
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' legacy Undo after reverting an upstream text edit clears the downstream warning', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const read = () => f.store.getCanvas(projectId, canvasId);
    const { nodes } = await read();
    nodes.push({ id: 'text', type: 'text', position: { x: 0, y: 0 },
      data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' } });
    await f.store.updateCanvas(projectId, canvasId, { nodes, edges: [{ id: 'link', source: 'text', target: nodeId }] });
    assert.equal((await f.submit()).status, 200);
    const original = await read();
    assert.equal(f.keys().length, 1);
    const { state, useAppStore, canvasSaves, key } = await legacyClient(t, f, original);
    // Edit the upstream prompt, then revert it without a history entry:
    // only the downstream warning is left, and Undo restores the snapshot
    // from before the upstream edit.
    state.updateNode('text', { prompt: 'changed' }, true, true);
    assert.ok(await canvasSaves.flushAll());
    assert.equal((await read()).nodes[0].data.stale, true);
    state.updateNode('text', { prompt: 'upstream' }, true, false);
    assert.ok(await canvasSaves.flushAll());
    assert.equal((await read()).nodes[1].data.prompt, 'upstream');
    assert.equal((await read()).nodes[0].data.stale, true);
    state.undo();
    assert.ok(await canvasSaves.flushAll());
    const restored = await read();
    assert.equal(restored.nodes[0].data.stale, false);
    useAppStore.setState({ canvases: { [key]: restored } });
    await state.runStaleNodes();
    assert.deepEqual(
      { requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
      { requests: 1, takes: 1 });
    // A genuine upstream change still keeps its warning on an unchanged lookup.
    const genuine = await read();
    genuine.nodes[1].data.prompt = 'changed again';
    Object.assign(genuine.nodes[0].data,
      { stale: true, staleReason: 'Upstream "Source" updated', staleSince: '2026-01-01T00:00:00.000Z' });
    await f.store.updateCanvas(projectId, canvasId, { nodes: genuine.nodes });
    const edited = await read();
    const lookup = structuredClone(edited.nodes);
    Object.assign(lookup[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
    const saved = await f.app.request(f.url.split('/nodes/')[0], { method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: edited.revision, nodes: lookup, edges: edited.edges }) });
    assert.equal(saved.status, 200, await saved.text());
    assert.equal((await read()).nodes[0].data.stale, true);
    assert.equal(f.keys().length, 1);
  });

  for (const variant of ['rename', 'batch', 'reorder', 'frameReview', 'legacyRename', 'legacyBatch', 'autoModel', 'autoModelLegacy'] as const) {
    test(kind + ' legacy warning-only Undo after a ' + variant + ' change spends no extra request', async t => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const read = () => f.store.getCanvas(projectId, canvasId);
      if (variant.startsWith('autoModel')) {
        // No model on the node: generation resolves and persists one.
        const { nodes } = await read();
        delete nodes[0].data.model;
        delete nodes[0].data.providerId;
        // A seed the take cannot vouch for forces the fingerprint proof.
        nodes[0].data.seed = 7;
        await f.store.updateCanvas(projectId, canvasId, { nodes });
      }
      assert.equal((await f.submit()).status, 200);
      let original = await read();
      assert.equal(f.keys().length, 1);
      if (variant.startsWith('autoModel')) {
        const take = original.nodes[0].data.takeHistory!.at(-1)!;
        assert.equal(original.nodes[0].data.model, take.modelId);
      }
      if (variant === 'autoModelLegacy') {
        // A take recorded before the fix fingerprinted the inputs without
        // the resolved model/provider that were persisted afterwards.
        const nodes = structuredClone(original.nodes);
        const node = structuredClone(nodes[0]);
        delete node.data.model;
        delete node.data.providerId;
        const snapshot = await captureRunInputs(f.store, await f.store.getProject(projectId),
          { ...original, nodes: [node] }, node, undefined);
        const take = nodes[0].data.takeHistory!.at(-1)!;
        Object.assign(take, await takeFingerprints(f.store, projectId, fingerprint(snapshot),
          take.outputAssets!, undefined, generationFingerprint(snapshot)));
        await f.store.updateCanvas(projectId, canvasId, { nodes });
        original = await read();
      }
      if (variant.startsWith('legacy')) {
        // A take recorded by the previous executor has no generation
        // fingerprint; rename/batch must not make its Undo spend credits.
        const nodes = structuredClone(original.nodes);
        delete nodes[0].data.takeHistory!.at(-1)!.generationFingerprint;
        await f.store.updateCanvas(projectId, canvasId, { nodes });
        original = await read();
      }
      if (variant === 'reorder') {
        // The same fields serialized in a different order are not an edit.
        const reordered = structuredClone(original.nodes);
        reordered[0].data = Object.fromEntries(Object.entries(reordered[0].data).reverse()) as CanvasNodeData;
        await f.store.updateCanvas(projectId, canvasId, { nodes: reordered });
        original = await read();
      }
      const { state, useAppStore, canvasSaves, key } = await legacyClient(t, f, original);
      if (variant.endsWith('ename')) state.updateNode(nodeId, { label: 'Renamed' });
      else if (variant.endsWith('atch')) state.updateNode(nodeId, { batchCount: 2 });
      else if (variant === 'frameReview') {
        state.updateNode(nodeId, { adaptFrameReview: { key: 'k', frameId: 'f', status: 'clear' } });
      }
      assert.ok(await canvasSaves.flushAll());
      // Optimize, revert without a history entry, then legacy Undo.
      state.updateNode(nodeId, { prompt: 'changed' }, true, true);
      assert.ok(await canvasSaves.flushAll());
      state.updateNode(nodeId, { prompt: 'original' }, true, false);
      assert.ok(await canvasSaves.flushAll());
      assert.equal((await read()).nodes[0].data.stale, true);
      state.undo();
      assert.ok(await canvasSaves.flushAll());
      const restored = await read();
      assert.equal(restored.nodes[0].data.stale, false);
      if (variant.endsWith('ename')) assert.equal(restored.nodes[0].data.label, 'Renamed');
      if (variant.endsWith('atch')) assert.equal(restored.nodes[0].data.batchCount, 2);
      useAppStore.setState({ canvases: { [key]: restored } });
      await state.runStaleNodes();
      assert.deepEqual(
        { requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
        { requests: 1, takes: 1 });
    });
  }

  for (const remoteEdit of ['title', 'move', 'add', 'genuine'] as const) {
    test(kind + ' interrupted Undo draft recovered after a remote ' + remoteEdit + ' edit keeps one take', async t => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      assert.equal((await f.submit()).status, 200);
      const original = await read();
      assert.equal(f.keys().length, 1);
      const { useAppStore, canvasSaves, server } = await loadCanvasStore(t);
      const { decodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
      const drafts: Array<{ key: string[]; payload: string }> = [];
      (globalThis.window as unknown as Record<string, unknown>).__OPENTV_DESKTOP__ = {
        canvasDrafts: async ({ action, key, payload }: { action: string; key: string[]; payload?: string }) => {
          if (action === 'put' && payload) drafts.push({ key, payload });
          return {};
        },
      };
      const headers = { 'content-type': 'application/json' };
      const send = globalThis.fetch;
      const saves: unknown[] = [];
      let failSaves = false;
      t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
        if (input !== url) return send(input, init);
        if (failSaves) return new Response('interrupted', { status: 500 });
        const result = await f.app.request(url, init);
        assert.equal(result.status, 200);
        saves.push(JSON.parse(String(init?.body)).historyRestore);
        return result;
      });
      const key = projectId + ':' + canvasId;
      useAppStore.setState({
        activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
        accountStatus: { signedIn: false }, projects: [f.project], pushToast: () => {},
        runWorkflow: async (scope: { nodeIds: string[] }) => {
          const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
          assert.equal(result.status, 200, await result.text());
        },
      });
      const state = useAppStore.getState();
      state.updateNode(nodeId, { prompt: 'changed' }, true, true);
      assert.ok(await canvasSaves.flushAll());
      state.updateNode(nodeId, { prompt: 'original' }, true, false);
      assert.ok(await canvasSaves.flushAll());
      assert.equal((await read()).nodes[0].data.stale, true);
      // Interrupt the Undo save; the desktop draft is all that survives.
      failSaves = true;
      drafts.length = 0;
      state.undo();
      await t.waitFor(() => assert.ok(drafts.some(draft => draft.payload.includes('"historyRestore":true'))),
        { timeout: 5000 });
      const captured = drafts.filter(draft => draft.payload.includes('"historyRestore":true')).at(-1)!;
      const draft = decodeDraft(captured.key, captured.payload);
      assert.equal(draft.historyRestore, true);
      await canvasSaves.canLeave(() => true);
      failSaves = false;
      // Another session edits the canvas before the draft is restored.
      const remote = await read();
      if (remoteEdit === 'title') await f.store.updateCanvas(projectId, canvasId, { name: 'Renamed canvas' });
      else if (remoteEdit === 'move') {
        remote.nodes[0].position = { x: 400, y: 300 };
        await f.store.updateCanvas(projectId, canvasId, { nodes: remote.nodes });
      } else if (remoteEdit === 'add') {
        remote.nodes.push({ id: 'unrelated', type: 'text', position: { x: 0, y: 400 },
          data: { nodeType: 'text', label: 'Notes', status: 'idle', prompt: 'unrelated' } });
        await f.store.updateCanvas(projectId, canvasId, { nodes: remote.nodes });
      } else {
        // A genuine warning from the other editor must survive recovery.
        remote.nodes[0].data.prompt = 'remote changed';
        Object.assign(remote.nodes[0].data,
          { stale: true, staleReason: 'Parameters changed', staleSince: '2026-01-02T00:00:00.000Z' });
        await f.store.updateCanvas(projectId, canvasId, { nodes: remote.nodes });
      }
      const expected = await read();
      assert.notEqual(expected.revision, draft.canvas.revision);
      saves.length = 0;
      useAppStore.setState({ canvases: { [key]: expected } });
      assert.ok(state.restoreCanvasDraft(captured.key, draft, expected));
      assert.ok(await canvasSaves.flushAll());
      const restored = await read();
      if (remoteEdit === 'genuine') {
        assert.deepEqual(saves, [undefined]);
        assert.equal(restored.nodes[0].data.prompt, 'remote changed');
        assert.equal(restored.nodes[0].data.stale, true);
      } else {
        assert.deepEqual(saves, [true]);
        assert.equal(restored.nodes[0].data.stale, false);
        if (remoteEdit === 'title') assert.equal(restored.name, 'Renamed canvas');
        if (remoteEdit === 'move') assert.deepEqual(restored.nodes[0].position, { x: 400, y: 300 });
        if (remoteEdit === 'add') assert.ok(restored.nodes.some(node => node.id === 'unrelated'));
        useAppStore.setState({ canvases: { [key]: restored } });
        await state.runStaleNodes();
      }
      assert.deepEqual(
        { requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
        { requests: 1, takes: 1 });
    });
  }

  test(kind + ' unchanged lookup cannot clear the warning after an explicit spec change', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId] = f.args;
    const read = () => f.store.getCanvas(projectId, canvasId);
    const { nodes } = await read();
    if (kind === 'image') nodes[0].data.resolution = '1K';
    else Object.assign(nodes[0].data, { resolution: '720p', durationSec: 5 });
    await f.store.updateCanvas(projectId, canvasId, { nodes });
    assert.equal((await f.submit()).status, 200);
    const warning = { stale: true, staleReason: 'Parameters changed', staleSince: '2026-01-01T00:00:00.000Z' };
    const phases: Array<Partial<CanvasNodeData>> = kind === 'image'
      ? [{ resolution: '2K' }]
      : [{ resolution: '1080p' }, { resolution: '720p', durationSec: 10 }];
    for (const patch of phases) {
      const edited = structuredClone((await read()).nodes);
      Object.assign(edited[0].data, patch, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: edited });
      const current = await read();
      const lookup = structuredClone(current.nodes);
      Object.assign(lookup[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
      const saved = await f.app.request(f.url.split('/nodes/')[0], { method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: current.revision, nodes: lookup, edges: current.edges }) });
      assert.equal(saved.status, 200, await saved.text());
      assert.partialDeepStrictEqual((await read()).nodes[0].data, warning);
    }
    // Reverting the spec edit makes the warning false again: a legacy Undo
    // clearing it must not spend another request.
    const reverted = structuredClone((await read()).nodes);
    if (kind === 'image') reverted[0].data.resolution = '1K';
    else Object.assign(reverted[0].data, { resolution: '720p', durationSec: 5 });
    Object.assign(reverted[0].data, warning);
    await f.store.updateCanvas(projectId, canvasId, { nodes: reverted });
    const current = await read();
    const undo = structuredClone(current.nodes);
    Object.assign(undo[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
    const saved = await f.app.request(f.url.split('/nodes/')[0], { method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.revision, nodes: undo, edges: current.edges }) });
    assert.equal(saved.status, 200, await saved.text());
    assert.equal((await read()).nodes[0].data.stale, false);
    assert.equal(f.keys().length, 1);
  });

  test(kind + ' run review does not reuse a completed take after the batch count grows', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const read = () => f.store.getCanvas(projectId, canvasId);
    assert.equal((await f.submit()).status, 200);
    const models = await f.studio.providers.listModels({});
    const review = async () => reviewRun(f.store, projectId, canvasId, { nodeIds: [nodeId] },
      (await read()).revision!, models, () => true, f.studio.providers);
    assert.equal((await review()).rows[0].state, 'reuse');
    const { nodes } = await read();
    nodes[0].data.batchCount = 2;
    await f.store.updateCanvas(projectId, canvasId, { nodes });
    assert.notEqual((await review()).rows[0].state, 'reuse');
    assert.equal(f.keys().length, 1);
  });
}

test('video warning proof resolves a compatible model with an unset mode', async t => {
  const f = await setup(t, 'video', 1);
  const [projectId, canvasId] = f.args;
  const read = () => f.store.getCanvas(projectId, canvasId);
  assert.equal((await f.submit()).status, 200);
  const generated = await read();
  const asset = generated.nodes[0].data.outputAssets![0];
  const descriptor: ModelDescriptor = {
    id: 'studio/edit-v1', name: 'Studio Edit', displayName: 'Studio Edit',
    providerId: 'edit-studio', providerKind: 'openai-compatible', modality: 'video',
    categories: [], costTier: 'standard', supportedModes: ['video-to-video'],
    compatible: { source: 'catalog', protocol: 'openai-videos', declared: {} },
    capabilities: { maxInputVideos: 1 },
  };
  // The take was captured with the resolved model, so its fingerprint
  // covers the connected source video even though the node mode is unset.
  const node = structuredClone(generated.nodes[0]);
  Object.assign(node.data, { model: descriptor.id, providerId: descriptor.providerId, inputAssets: [asset] });
  delete node.data.mode;
  const project = await f.store.getProject(projectId);
  const canvas = { ...generated, nodes: [node] };
  const snapshot = await captureRunInputs(f.store, project, canvas, node, undefined, undefined, descriptor);
  assert.equal(snapshot.files.length, 1);
  const take = node.data.takeHistory![0];
  take.inputFingerprint = (await takeFingerprints(
    f.store, projectId, fingerprint(snapshot), take.outputAssets!, undefined)).inputFingerprint;
  Object.assign(node.data,
    { stale: true, staleReason: 'Parameters changed', staleSince: '2026-01-01T00:00:00.000Z' });
  await f.store.updateCanvas(projectId, canvasId, { nodes: [node] });
  const edited = await read();
  const lookup = structuredClone(edited.nodes);
  Object.assign(lookup[0].data, { stale: false, staleReason: undefined, staleSince: undefined });
  const executor = f.reopen();
  const providers = (executor as unknown as { providers: Record<string, unknown> }).providers;
  providers.listModels = async () => [descriptor];
  const merged = await executor.mergeClientCanvasNodes(edited, lookup, false, edited.edges);
  assert.equal(merged[0].data.stale, false);
  assert.equal(f.keys().length, 1);
});
