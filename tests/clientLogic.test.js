import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizePlan, serializePlan, isPlanResponse, createPlanWriter } from '../client/src/lib/planSync.js';
import * as registry from '../client/src/lib/planWriterRegistry.js';
import { initialPoll, pollSucceeded, pollFailed, loadView, isSignedOutError } from '../client/src/lib/pollState.js';

describe('sanitizePlan / serializePlan / isPlanResponse', () => {
  test('drops malformed entries', () => {
    assert.deepEqual(sanitizePlan({ 1: ['Ohio State', '', 5], 2: 'nope', 3: [] }), { 1: ['Ohio State'] });
    for (const junk of [null, undefined, 'x', 42, [], [['a']]]) assert.deepEqual(sanitizePlan(junk), {});
  });
  test('equal plans serialize equally regardless of key order; empty weeks do not count', () => {
    assert.equal(serializePlan({ 2: ['A'], 1: ['B'] }), serializePlan({ 1: ['B'], 2: ['A'] }));
    assert.notEqual(serializePlan({ 1: ['A'] }), serializePlan({ 1: ['B'] }));
    assert.equal(serializePlan({ 1: [] }), serializePlan({}));
  });
  test('only a real plan object counts as a plan response', () => {
    assert.equal(isPlanResponse({}), true);
    assert.equal(isPlanResponse({ 1: ['Iowa'] }), true);
    for (const bad of [undefined, null, [], 'x', 3]) assert.equal(isPlanResponse(bad), false, String(bad));
  });
});

// A save you control: resolves or rejects when you say so.
function deferredSave() {
  const calls = [];
  const save = plan => new Promise((resolve, reject) => calls.push({ plan, resolve, reject }));
  return { save, calls };
}
const tick = () => new Promise(r => setImmediate(r));

describe('createPlanWriter', () => {
  test('sends an edit, and nothing when the plan already matches the server', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: { 1: ['Iowa'] } });
    w.submit({ 1: ['Iowa'] });
    await tick();
    assert.equal(calls.length, 0);
    w.submit({ 1: ['Iowa'], 2: ['Purdue'] });
    await tick();
    assert.equal(calls.length, 1);
    calls[0].resolve();
    await w.idle();
    assert.equal(calls.length, 1);
  });

  test('add then remove a team while the first save is pending still ends at the removal', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({ 1: ['Michigan'] });            // B
    await tick();
    w.submit({});                             // back to A while B is in flight
    await tick();
    assert.equal(calls.length, 1, 'only one request in flight at a time');
    calls[0].resolve();
    await tick();
    assert.equal(calls.length, 2, 'the revert is sent after B is acknowledged');
    assert.deepEqual(calls[1].plan, {});
    calls[1].resolve();
    await w.idle();
  });

  test('saves never overlap and arrive in order, collapsing to the latest', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({ 1: ['A'] });
    await tick();
    w.submit({ 1: ['A', 'B'] });
    w.submit({ 1: ['A', 'B'], 2: ['C'] });
    await tick();
    assert.equal(calls.length, 1);
    calls[0].resolve();
    await tick();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].plan, { 1: ['A', 'B'], 2: ['C'] }); // the middle edit is skipped, not replayed late
    calls[1].resolve();
    await w.idle();
  });

  test('a failed save reports it, keeps the draft, and retry sends the latest plan', async () => {
    const { save, calls } = deferredSave();
    const statuses = [];
    const w = createPlanWriter({ save, acknowledged: {}, onStatus: s => statuses.push(s) });
    w.submit({ 1: ['Iowa'] });
    await tick();
    calls[0].reject(new Error('offline'));
    await w.idle();
    assert.equal(statuses.at(-1), 'failed');
    w.retry();
    await tick();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].plan, { 1: ['Iowa'] });
    calls[1].resolve();
    await w.idle();
    assert.equal(statuses.at(-1), 'idle');
  });

  test('the next edit after a failure tries again on its own', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({ 1: ['Iowa'] });
    await tick();
    calls[0].reject(new Error('offline'));
    await w.idle();
    w.submit({ 1: ['Iowa'], 2: ['Purdue'] });
    await tick();
    assert.equal(calls.length, 2);
    calls[1].resolve();
    await w.idle();
  });

  test('rebase accepts a cleaned-up plan as the baseline without uploading it', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: { 1: ['Michigan'] } });
    w.rebase({ 1: ['Michigan'] }, {});        // the game locked, so the pick is hidden
    w.submit({});                             // the effect that follows the state change
    await tick();
    assert.equal(calls.length, 0);
    w.submit({ 3: ['Iowa'] });                // a real edit later uploads the full, cleaned plan
    await tick();
    assert.deepEqual(calls[0].plan, { 3: ['Iowa'] });
    calls[0].resolve();
    await w.idle();
  });

  test('rebase does nothing while the user has unsaved edits', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: { 1: ['Michigan'] } });
    w.rebase({ 1: ['Michigan'], 2: ['Iowa'] }, { 2: ['Iowa'] }); // prev != acknowledged: it was an edit
    w.submit({ 2: ['Iowa'] });
    await tick();
    assert.equal(calls.length, 1);
    calls[0].resolve();
    await w.idle();
  });

  test('an edit made in the same tick as a no-op submit is still sent', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({});                   // nothing to send (matches the server)...
    w.submit({ 1: ['Iowa'] });      // ...and an edit arrives before any microtask runs
    await tick();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].plan, { 1: ['Iowa'] });
    calls[0].resolve();
    await w.idle();
  });

  test('after a failed save whose outcome is unknown, a revert to the old plan is still sent on retry', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({ 1: ['Michigan'] });
    await tick();
    calls[0].reject(new Error('response lost')); // the server may have applied it
    await w.idle();
    w.submit({});                                 // the player takes it back: equals what we last knew
    await tick();
    assert.equal(calls.length, 2, 'the revert must be sent, not skipped as "unchanged"');
    assert.deepEqual(calls[1].plan, {});
    calls[1].resolve();
    await w.idle();
    w.submit({});                                 // now the outcome is known, so no further send
    await tick();
    assert.equal(calls.length, 2);
  });

  test('retry after a failure sends the latest plan even if it equals the last known one', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({ 1: ['Michigan'] });
    await tick();
    calls[0].reject(new Error('offline'));
    await w.idle();
    assert.equal(w.isFailed(), true);
    assert.deepEqual(w.draft(), { 1: ['Michigan'] });
    w.retry();
    await tick();
    assert.equal(calls.length, 2);
    calls[1].resolve();
    await w.idle();
    assert.equal(w.isFailed(), false);
  });

  test('dispose stops queued saves but cannot recall the one in flight', async () => {
    const { save, calls } = deferredSave();
    const w = createPlanWriter({ save, acknowledged: {} });
    w.submit({ 1: ['Michigan'] });
    await tick();
    w.submit({ 1: ['Michigan'], 2: ['Iowa'] });   // queued behind the first
    w.dispose();
    calls[0].resolve();
    await w.idle();
    await tick();
    assert.equal(calls.length, 1);
    w.submit({ 3: ['Purdue'] });                  // a disposed writer ignores new edits too
    await tick();
    assert.equal(calls.length, 1);
  });

  test('status updates can be redirected to a remounted sheet', async () => {
    const { save, calls } = deferredSave();
    const first = [], second = [];
    const w = createPlanWriter({ save, acknowledged: {}, onStatus: s => first.push(s) });
    w.submit({ 1: ['Michigan'] });
    await tick();
    w.setOnStatus(s => second.push(s));
    calls[0].reject(new Error('offline'));
    await w.idle();
    assert.deepEqual(first, ['saving']);
    assert.deepEqual(second, ['failed']);
  });

  test('idle resolves immediately when nothing is queued', async () => {
    const w = createPlanWriter({ save: async () => {}, acknowledged: {} });
    await w.idle();
  });
});

describe('poll state', () => {
  test('success -> failed refresh -> success clears the error and keeps data throughout', () => {
    let s = initialPoll;
    assert.equal(loadView({ error: s.error, hasData: s.loaded }), 'none');
    s = pollSucceeded();
    s = pollFailed(s, 'Failed to load');
    assert.equal(loadView({ error: s.error, hasData: s.loaded }), 'stale'); // earlier data stays visible
    s = pollSucceeded();
    assert.equal(s.error, '');
    assert.equal(loadView({ error: s.error, hasData: s.loaded }), 'none');
  });
  test('a failure before anything loaded blocks, and recovery unblocks', () => {
    let s = pollFailed(initialPoll, 'Failed to load');
    assert.equal(loadView({ error: s.error, hasData: s.loaded }), 'blocking');
    s = pollSucceeded();
    assert.equal(loadView({ error: s.error, hasData: s.loaded }), 'none');
  });
});

describe('loadView', () => {
  test('a failed first load blocks with the error', () => assert.equal(loadView({ error: 'x', hasData: false }), 'blocking'));
  test('a failed refresh keeps showing the earlier data', () => assert.equal(loadView({ error: 'x', hasData: true }), 'stale'));
  test('no error is fine either way', () => {
    assert.equal(loadView({ error: '', hasData: true }), 'none');
    assert.equal(loadView({ error: '', hasData: false }), 'none');
  });
});

describe('isSignedOutError', () => {
  test('only a 401 means signed out', () => {
    assert.equal(isSignedOutError({ status: 401 }), true);
    for (const e of [{ status: 500 }, { status: 403 }, new TypeError('Failed to fetch'), null, undefined]) {
      assert.equal(isSignedOutError(e), false);
    }
  });
});

describe('plan writer registry', () => {
  const writer = () => createPlanWriter({ save: async () => {}, acknowledged: {} });
  const failedWriter = async () => {
    const w = createPlanWriter({ save: async () => { throw new Error('x'); }, acknowledged: {} });
    await w.submit({ 1: ['Michigan'] });
    return w;
  };

  test('hands back a failed draft for the same player and season only', async () => {
    registry.disposeAll();
    const w = await failedWriter();
    registry.register(1, 2027, w);
    assert.equal(registry.failedWriterFor(1, 2027), w);
    assert.equal(registry.failedWriterFor(2, 2027), null);  // another player never inherits it
    assert.equal(registry.failedWriterFor(1, 2028), null);
  });

  test('a healthy writer is not handed back', () => {
    registry.disposeAll();
    registry.register(1, 2027, writer());
    assert.equal(registry.failedWriterFor(1, 2027), null);
  });

  test('a different player taking over disposes the previous writer', async () => {
    registry.disposeAll();
    let sends = 0;
    const mine = createPlanWriter({ save: async () => { sends++; throw new Error('x'); }, acknowledged: {} });
    await mine.submit({ 1: ['Michigan'] });
    assert.equal(sends, 1);
    registry.register(1, 2027, mine);
    registry.forgetOthers(2);
    assert.equal(registry.failedWriterFor(1, 2027), null);
    await mine.submit({ 9: ['Iowa'] });  // disposed: nothing is sent under the new player's session
    await mine.retry();
    assert.equal(sends, 1);
  });

  test('the same player keeps their writer; sign-out disposes it', async () => {
    registry.disposeAll();
    const w = await failedWriter();
    registry.register(1, 2027, w);
    registry.forgetOthers(1);
    assert.equal(registry.failedWriterFor(1, 2027), w);
    registry.disposeAll();
    assert.equal(registry.failedWriterFor(1, 2027), null);
  });
});
