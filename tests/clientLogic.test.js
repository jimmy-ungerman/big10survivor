import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizePlan, serializePlan, resolveInitialPlan, needsSave } from '../client/src/lib/planSync.js';
import { loadView, isSignedOutError } from '../client/src/lib/pollState.js';

const plan = (o) => o;

describe('sanitizePlan / serializePlan', () => {
  test('drops malformed entries', () => {
    assert.deepEqual(sanitizePlan({ 1: ['Ohio State', '', 5], 2: 'nope', 3: [] }), { 1: ['Ohio State'] });
    for (const junk of [null, undefined, 'x', 42, [], [['a']]]) assert.deepEqual(sanitizePlan(junk), {});
  });
  test('equal plans serialize equally regardless of key order', () => {
    assert.equal(serializePlan({ 2: ['A'], 1: ['B'] }), serializePlan({ 1: ['B'], 2: ['A'] }));
    assert.notEqual(serializePlan({ 1: ['A'] }), serializePlan({ 1: ['B'] }));
  });
  test('empty weeks do not count as a difference', () => {
    assert.equal(serializePlan({ 1: [] }), serializePlan({}));
  });
});

describe('resolveInitialPlan', () => {
  test('uses the server plan and treats it as already synced', () => {
    const server = plan({ 1: ['Michigan'] });
    const r = resolveInitialPlan({ serverPlan: server, serverOk: true, localPlan: { 9: ['Iowa'] } });
    assert.deepEqual(r.planData, server);
    assert.deepEqual(r.syncedPlan, server);
    assert.equal(r.syncEnabled, true);
    assert.equal(needsSave(r), false); // loading must not trigger an upload
  });

  test('an empty server plan adopts the local one and uploads it', () => {
    const r = resolveInitialPlan({ serverPlan: {}, serverOk: true, localPlan: { 2: ['Iowa'] } });
    assert.deepEqual(r.planData, { 2: ['Iowa'] });
    assert.equal(needsSave(r), true);
  });

  test('nothing anywhere stays empty and uploads nothing', () => {
    const r = resolveInitialPlan({ serverPlan: {}, serverOk: true, localPlan: {} });
    assert.deepEqual(r.planData, {});
    assert.equal(needsSave(r), false);
  });

  test('if the server could not be read, never upload — even after edits', () => {
    const r = resolveInitialPlan({ serverPlan: undefined, serverOk: false, localPlan: { 1: ['Michigan'] } });
    assert.deepEqual(r.planData, { 1: ['Michigan'] }); // still usable from this device
    assert.equal(r.syncEnabled, false);
    assert.equal(needsSave({ ...r, planData: { 1: ['Michigan'], 2: ['Iowa'] } }), false);
  });

  test('a corrupt local value is ignored', () => {
    const r = resolveInitialPlan({ serverPlan: {}, serverOk: true, localPlan: 'garbage' });
    assert.deepEqual(r.planData, {});
  });
});

describe('needsSave', () => {
  const synced = { 1: ['Michigan'] };
  test('an edit is uploaded', () => {
    assert.equal(needsSave({ planData: { 1: ['Michigan'], 2: ['Iowa'] }, syncedPlan: synced, syncEnabled: true }), true);
  });
  test('removing the last team is a change worth uploading', () => {
    assert.equal(needsSave({ planData: {}, syncedPlan: synced, syncEnabled: true }), true);
  });
  test('an identical plan is not re-uploaded', () => {
    assert.equal(needsSave({ planData: { 1: ['Michigan'] }, syncedPlan: synced, syncEnabled: true }), false);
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
