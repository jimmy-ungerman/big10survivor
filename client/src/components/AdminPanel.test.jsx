import React from 'react';
import { describe, test, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';

vi.mock('../api/index.js', () => ({ api: { getMissingPicks: vi.fn(), getLeaderboard: vi.fn(), getNotJoined: vi.fn() } }));
vi.mock('../App.jsx', () => ({ useAuth: () => ({ user: { id: 1, isAdmin: true, season: { over: false, year: 2027 } } }) }));
vi.mock('./OpenSeasonForm.jsx', () => ({ default: () => null }));
import { api } from '../api/index.js';
import AdminPanel from './AdminPanel.jsx';
import { MIN_PASSWORD_LENGTH } from '../../../shared/passwordPolicy.js';

describe('Add player form', () => {
  test('requires the same minimum temporary password length the server enforces', async () => {
    api.getMissingPicks.mockResolvedValue({ missing: [], week: 1, season: 2027, totalActive: 0, nextKickoff: null });
    api.getLeaderboard.mockResolvedValue({ leaderboard: [], currentWeek: 1, season: 2027 });
    api.getNotJoined.mockResolvedValue({ users: [] });
    await act(async () => { render(<AdminPanel />); });
    const input = screen.getByPlaceholderText('Temp password');
    expect(Number(input.getAttribute('minlength'))).toBe(MIN_PASSWORD_LENGTH);
    expect(input.value.length).toBeGreaterThanOrEqual(MIN_PASSWORD_LENGTH); // and the generated one meets it
  });
});
