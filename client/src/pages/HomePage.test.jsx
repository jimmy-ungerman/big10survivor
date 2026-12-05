import React from 'react';
import { describe, test, expect, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

const auth = vi.hoisted(() => ({ user: { id: 1, username: 'jimmy', isAdmin: false, season: { over: false }, joined: true } }));
vi.mock('../App.jsx', () => ({ useAuth: () => ({ user: auth.user, logout: vi.fn() }) }));
vi.mock('../api/index.js', () => ({ api: {} }));
// The tabs are not under test here.
vi.mock('../components/SeasonBanner.jsx', () => ({ default: () => null }));
vi.mock('../components/WeekPicker.jsx', () => ({ default: () => <div>week picker</div> }));
vi.mock('../components/WeekView.jsx', () => ({ default: () => null }));
vi.mock('../components/Leaderboard.jsx', () => ({ default: () => null }));
vi.mock('../components/PlanningSheet.jsx', () => ({ default: () => null }));
vi.mock('../components/AdminPanel.jsx', () => ({ default: () => null }));
vi.mock('../components/ChangePasswordPanel.jsx', () => ({ default: ({ onClose }) => <div>password panel <button onClick={onClose}>close it</button></div> }));
import HomePage from './HomePage.jsx';

describe('the Password toggle', () => {
  test('tells assistive technology whether the panel is open', async () => {
    await act(async () => { render(<HomePage />); });
    const toggle = screen.getByRole('button', { name: 'Password' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('password panel')).toBeNull();

    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('password panel')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByText('close it')); });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });
});
