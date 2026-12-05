import React from 'react';
import { describe, test, expect, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const auth = vi.hoisted(() => ({ login: vi.fn() }));
vi.mock('../App.jsx', () => ({ useAuth: () => ({ login: auth.login }) }));
vi.mock('../api/index.js', () => ({ api: { registrationStatus: vi.fn().mockResolvedValue({ open: false }) } }));
import LoginPage from './LoginPage.jsx';

describe('LoginPage', () => {
  test('shows the lockout message from the server so a locked player knows why and for how long', async () => {
    auth.login.mockRejectedValue(new Error('Too many failed attempts. Try again in 15 minutes.'));
    await act(async () => { render(<MemoryRouter><LoginPage /></MemoryRouter>); });
    const [user, pass] = [document.querySelector('input[type="text"]'), document.querySelector('input[type="password"]')];
    fireEvent.change(user, { target: { value: 'alice' } });
    fireEvent.change(pass, { target: { value: 'whatever-it-is' } });
    await act(async () => { fireEvent.submit(user.closest('form')); });
    expect(screen.getByText('Too many failed attempts. Try again in 15 minutes.')).toBeTruthy();
  });
});
