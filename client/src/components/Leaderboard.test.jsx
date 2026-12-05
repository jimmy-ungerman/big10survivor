import React from 'react';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, within, fireEvent } from '@testing-library/react';

vi.mock('../api/index.js', () => ({ api: { getLeaderboard: vi.fn(), setUserPaid: vi.fn() } }));
vi.mock('../App.jsx', () => ({ useAuth: () => ({ user: { id: 1, isAdmin: true } }) }));

import { api } from '../api/index.js';
import Leaderboard from './Leaderboard.jsx';

const player = (id, username, over = {}) => ({
  id, username, fullName: `${username} Smith`, isAdmin: false, isEliminated: false, eliminatedWeek: null,
  eliminationPicks: [], isPaid: false, mustChangePassword: false, weeksSurvived: 0,
  currentWeekPicks: [], hiddenPickCount: 0, usedTeams: [], teamHistory: [], remainingTeams: [],
  teamsRemaining: 18, doublePlan: { status: 'ok', singlesLeft: 8, message: null }, ...over,
});
const payload = (...players) => ({
  leaderboard: players, currentWeek: 3, season: 2027, seasonOver: false, totalPot: 50, entryFee: 25,
});
const mount = () => act(async () => { render(<Leaderboard />); });
const nextPoll = () => act(async () => { await vi.advanceTimersByTimeAsync(60 * 1000); });

describe('Leaderboard polling', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('a failed refresh keeps the standings with a notice, and recovery clears it', async () => {
    api.getLeaderboard
      .mockResolvedValueOnce(payload(player(2, 'alice')))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(payload(player(2, 'alice'), player(3, 'carol')));
    await mount();
    expect(screen.getByText('alice')).toBeTruthy();

    await nextPoll();
    expect(screen.getByText('alice')).toBeTruthy();
    expect(screen.getByText(/Couldn't refresh/)).toBeTruthy();
    expect(screen.queryByText('Failed to load standings')).toBeNull();

    await nextPoll();
    expect(screen.getByText('carol')).toBeTruthy();
    expect(screen.queryByText(/Couldn't refresh/)).toBeNull();
  });

  test('a failed first load blocks with the error', async () => {
    api.getLeaderboard.mockRejectedValue(new Error('network down'));
    await mount();
    expect(screen.getByText('Failed to load standings')).toBeTruthy();
  });
});

describe('Leaderboard polling in a hidden tab', () => {
  const setHidden = hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  };
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); });

  test('does not refresh while hidden, and catches up when the tab comes back', async () => {
    api.getLeaderboard.mockResolvedValue(payload(player(2, 'alice')));
    await mount();
    expect(api.getLeaderboard).toHaveBeenCalledTimes(1);
    setHidden(true);
    await nextPoll(); await nextPoll(); await nextPoll();
    expect(api.getLeaderboard).toHaveBeenCalledTimes(1);   // three minutes hidden, no requests
    setHidden(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.getLeaderboard).toHaveBeenCalledTimes(2);   // refreshed on return
  });
});

describe('payment toggle errors', () => {
  test('a failed toggle is announced next to that player only', async () => {
    api.getLeaderboard.mockResolvedValue(payload(player(2, 'alice'), player(3, 'bob')));
    api.setUserPaid.mockRejectedValue(new Error('Admin access required'));
    await mount();

    const [aliceToggle] = screen.getAllByText('Mark paid');
    await act(async () => { fireEvent.click(aliceToggle); });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Admin access required');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    const card = alert.closest('[class*="rounded-xl"]');
    expect(within(card).getByText('alice')).toBeTruthy();
    expect(within(card).queryByText('bob')).toBeNull();
  });

  test('the error clears on the next attempt', async () => {
    api.getLeaderboard.mockResolvedValue(payload(player(2, 'alice')));
    api.setUserPaid.mockRejectedValueOnce(new Error('nope')).mockResolvedValueOnce({ ok: true });
    await mount();
    await act(async () => { fireEvent.click(screen.getByText('Mark paid')); });
    expect(screen.getByRole('alert')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Mark paid')); });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
