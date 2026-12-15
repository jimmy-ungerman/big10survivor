import React from 'react';
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

vi.mock('../api/index.js', () => ({
  api: { getSchedule: vi.fn(), getMySeasonPicks: vi.fn(), getPlan: vi.fn(), savePlan: vi.fn() },
}));
const auth = vi.hoisted(() => ({ user: { id: 1 } }));
vi.mock('../App.jsx', () => ({ useAuth: () => ({ user: auth.user }) }));

import { api } from '../api/index.js';
import PlanningSheet from './PlanningSheet.jsx';
import * as planWriters from '../lib/planWriterRegistry.js';

const game = (id, home, away, homeAbbr, awayAbbr, over = {}) => ({
  espnId: id, homeTeam: home, awayTeam: away, homeAbbr, awayAbbr, homeRank: null, awayRank: null,
  commenceTime: '2030-09-07T16:00:00Z', status: 'scheduled', homeScore: null, awayScore: null, ...over,
});
// Week 1: Michigan hosts Purdue. Week 2: Ohio State hosts Rutgers.
// Michigan's cell reads "vs PUR" and Ohio State's reads "vs RUT".
const schedule = (week1 = {}) => ({
  season: 2027,
  schedule: {
    1: [game('g1', 'Michigan Wolverines', 'Purdue Boilermakers', 'MICH', 'PUR', week1)],
    2: [game('g2', 'Ohio State Buckeyes', 'Rutgers Scarlet Knights', 'OSU', 'RUT')],
  },
});

function setup({ plan = {}, sched = schedule() } = {}) {
  api.getSchedule.mockResolvedValue(sched);
  api.getMySeasonPicks.mockResolvedValue({ picks: [] });
  api.getPlan.mockResolvedValue({ planData: plan });
  api.savePlan.mockResolvedValue({ ok: true });
}
const mount = async () => {
  let view;
  await act(async () => { view = render(<PlanningSheet />); });
  return view;
};
// The retained writer is module state; start every test with none, as player 1.
beforeEach(() => { auth.user = { id: 1 }; planWriters.disposeAll(); });
const click = text => act(async () => { fireEvent.click(screen.getByText(text)); });
const planned = n => screen.getByText(new RegExp(`\\b${n} planned`));
const lastSaved = () => api.savePlan.mock.calls.at(-1)?.[1];

// A save you resolve or reject yourself.
function deferredSaves() {
  const pending = [];
  api.savePlan.mockImplementation(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  return pending;
}
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

describe('Plan tab loading', () => {
  beforeEach(() => localStorage.clear());

  test('shows the saved plan and uploads nothing', async () => {
    setup({ plan: { 1: ['Michigan'] } });
    await mount();
    expect(planned(1)).toBeTruthy();
    expect(api.savePlan).not.toHaveBeenCalled();
  });

  test('an empty plan loads without uploading an empty plan over the server copy', async () => {
    setup({ plan: {} });
    await mount();
    expect(planned(0)).toBeTruthy();
    expect(api.savePlan).not.toHaveBeenCalled();
  });

  test('an unreadable plan response is an error, not an empty plan', async () => {
    setup();
    api.getPlan.mockResolvedValue({}); // what the API client returns for an unparseable body
    await mount();
    expect(screen.getByText(/Could not load your saved plan/)).toBeTruthy();
    expect(api.savePlan).not.toHaveBeenCalled();
  });

  test('a failed plan request is an error and uploads nothing', async () => {
    setup();
    api.getPlan.mockRejectedValue(new Error('HTTP 500'));
    await mount();
    expect(screen.getByText(/Failed to load schedule/)).toBeTruthy();
    expect(api.savePlan).not.toHaveBeenCalled();
  });

  test('a plan cached in localStorage is ignored, and left in place', async () => {
    localStorage.setItem('big10survivor-plan-2027', JSON.stringify({ 1: ['Michigan'] }));
    setup({ plan: {} }); // the server (this account's plan) is empty
    await mount();
    expect(planned(0)).toBeTruthy();
    expect(api.savePlan).not.toHaveBeenCalled();
    // Not deleted: it may be a pre-sync plan that never reached the server.
    expect(localStorage.getItem('big10survivor-plan-2027')).not.toBeNull();
  });

  test('never writes the plan to localStorage', async () => {
    setup();
    await mount();
    await click('vs PUR');
    expect(Object.keys(localStorage).filter(k => k.startsWith('big10survivor-plan-'))).toEqual([]);
  });
});

describe('Plan tab editing', () => {
  test('an edit uploads the full plan once', async () => {
    setup();
    await mount();
    await click('vs PUR');
    expect(planned(1)).toBeTruthy();
    expect(api.savePlan).toHaveBeenCalledTimes(1);
    expect(api.savePlan).toHaveBeenCalledWith(2027, { 1: ['Michigan'] }, 1); // tagged with the signed-in player
  });

  test('hiding picks whose game has locked does not upload by itself', async () => {
    setup({ plan: { 1: ['Michigan'] }, sched: schedule({ status: 'complete' }) });
    await mount();
    expect(planned(0)).toBeTruthy();            // the locked pick is hidden
    expect(api.savePlan).not.toHaveBeenCalled(); // and nothing was uploaded
    await click('vs RUT');                       // a real edit later sends the cleaned plan
    expect(lastSaved()).toEqual({ 2: ['Ohio State'] });
  });

  test('adding then removing a team while the first save is in flight ends at the removal', async () => {
    setup();
    const saves = deferredSaves();
    await mount();
    await click('vs PUR');   // add Michigan: save #1 starts and stays pending
    await click('vs PUR');   // remove it again before #1 returns
    expect(saves).toHaveLength(1);       // never two requests at once
    saves[0].resolve({ ok: true });
    await settle();
    expect(saves).toHaveLength(2);       // the removal is still sent
    expect(saves[1] && api.savePlan.mock.calls[1][1]).toEqual({});
    saves[1].resolve({ ok: true });
    await settle();
    expect(planned(0)).toBeTruthy();
  });
});

describe('Plan tab save failures', () => {
  test('a failed save shows a notice, and Retry resends the latest plan', async () => {
    setup();
    api.savePlan.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true });
    await mount();
    await click('vs PUR');
    expect(screen.getByRole('alert').textContent).toMatch(/hasn't been saved/);
    expect(api.savePlan).toHaveBeenCalledTimes(1);

    await click('Retry');
    expect(api.savePlan).toHaveBeenCalledTimes(2);
    expect(lastSaved()).toEqual({ 1: ['Michigan'] });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('no notice while saves succeed', async () => {
    setup();
    await mount();
    await click('vs PUR');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Plan tab across tab switches and sign-ins', () => {
  test('a failed draft and its Retry survive leaving and reopening the tab', async () => {
    setup();
    api.savePlan.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true });
    const first = await mount();
    await click('vs PUR');
    expect(screen.getByRole('alert')).toBeTruthy();
    first.unmount();                      // switch to another tab...

    await mount();                        // ...and come back
    expect(planned(1)).toBeTruthy();      // the draft is still there, not the empty server copy
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(api.getPlan).toHaveBeenCalledTimes(1);

    await click('Retry');
    expect(api.savePlan).toHaveBeenCalledTimes(2);
    expect(lastSaved()).toEqual({ 1: ['Michigan'] });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a load abandoned mid-flight does not take over from the active sheet', async () => {
    setup();
    let releaseFirstLoad;
    api.getPlan.mockImplementationOnce(() => new Promise(resolve => { releaseFirstLoad = () => resolve({ planData: {} }); }));
    const abandoned = await mount();      // stuck waiting for the plan
    abandoned.unmount();

    api.getPlan.mockResolvedValue({ planData: {} });
    const saves = deferredSaves();
    const active = await mount();
    await click('vs PUR');                // a real save is now in flight
    await act(async () => { releaseFirstLoad(); }); // the abandoned load finally completes
    active.unmount();

    const loadsBefore = api.getPlan.mock.calls.length;
    await mount();                        // reopening must still wait for the in-flight save
    await settle();
    expect(api.getPlan.mock.calls.length).toBe(loadsBefore);
    saves[0].resolve({ ok: true });
    await settle();
    expect(api.getPlan.mock.calls.length).toBe(loadsBefore + 1);
  });

  test("a previous player's queued save is dropped when someone else opens the tab", async () => {
    setup();
    const saves = deferredSaves();
    const first = await mount();
    await click('vs PUR');                // player 1: save #1 in flight
    await click('vs RUT');                // and a second edit queued behind it
    expect(saves).toHaveLength(1);
    first.unmount();

    auth.user = { id: 2 };                // player 2 signs in and opens the tab
    await mount();
    saves[0].resolve({ ok: true });
    await settle();
    expect(api.savePlan).toHaveBeenCalledTimes(1); // player 1's queued edit was never sent
  });
});

describe('double-pick weeks the server has charged', () => {
  beforeEach(() => localStorage.clear());

  test('a week a cancellation left with one pick still counts toward the five', async () => {
    setup();
    api.getMySeasonPicks.mockResolvedValue({ picks: [], doubledWeeks: [1] });
    await mount();
    expect(screen.getByText('4 more 2-team weeks needed')).toBeTruthy();
  });

  test('without charged weeks all five are still needed', async () => {
    setup();
    await mount();
    expect(screen.getByText('5 more 2-team weeks needed')).toBeTruthy();
  });
});
