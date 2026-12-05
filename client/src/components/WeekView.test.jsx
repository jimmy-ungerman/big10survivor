import React from 'react';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

vi.mock('../api/index.js', () => ({ api: { getPicks: vi.fn() } }));
vi.mock('../App.jsx', () => ({ useAuth: () => ({ user: { id: 1 } }) }));

import { api } from '../api/index.js';
import WeekView from './WeekView.jsx';

const pick = (id, userId, username, team) => ({
  id, user_id: userId, username, picked_team: 'home', picked_team_name: team,
  home_team: team, away_team: 'Akron Zips', result: 'pending', game_status: 'scheduled',
  home_score: null, away_score: null, commence_time: '2030-09-07T16:00:00Z',
});
const payload = (...picks) => ({ picks, week: 3, season: 2027, hiddenCount: 0 });
const REFRESH_MS = 60 * 1000;

// Renders and lets the first load settle.
async function mount() {
  await act(async () => { render(<WeekView />); });
}
// Moves the clock to the next poll and lets it settle.
const nextPoll = () => act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS); });

describe('WeekView polling', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('shows the picks once loaded', async () => {
    api.getPicks.mockResolvedValue(payload(pick(1, 2, 'alice', 'Michigan')));
    await mount();
    expect(screen.getByText('alice')).toBeTruthy();
    expect(screen.getByText('Week 3 Picks')).toBeTruthy();
  });

  test('a failed refresh keeps the picks on screen with a notice, and recovery clears it', async () => {
    api.getPicks
      .mockResolvedValueOnce(payload(pick(1, 2, 'alice', 'Michigan')))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(payload(pick(1, 2, 'alice', 'Michigan'), pick(2, 3, 'carol', 'Iowa')));
    await mount();
    expect(screen.queryByText(/Couldn't refresh/)).toBeNull();

    await nextPoll(); // the failed refresh
    expect(screen.getByText('alice')).toBeTruthy();            // data is still there
    expect(screen.getByText(/Couldn't refresh/)).toBeTruthy(); // and we say it may be stale
    expect(screen.queryByText('Failed to load picks')).toBeNull(); // not the blocking error screen

    await nextPoll(); // recovery
    expect(screen.getByText('carol')).toBeTruthy();
    expect(screen.queryByText(/Couldn't refresh/)).toBeNull();
  });

  test('does not refresh while the tab is hidden, and catches up when it comes back', async () => {
    const setHidden = hidden => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    };
    api.getPicks.mockResolvedValue(payload(pick(1, 2, 'alice', 'Michigan')));
    await mount();
    setHidden(true);
    await nextPoll(); await nextPoll(); await nextPoll();
    expect(api.getPicks).toHaveBeenCalledTimes(1);
    setHidden(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.getPicks).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  });

  test('a failed first load blocks with the error, and the next poll recovers', async () => {
    api.getPicks
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(payload(pick(1, 2, 'alice', 'Michigan')));
    await mount();
    expect(screen.getByText('Failed to load picks')).toBeTruthy();

    await nextPoll();
    expect(screen.queryByText('Failed to load picks')).toBeNull();
    expect(screen.getByText('alice')).toBeTruthy();
  });
});
