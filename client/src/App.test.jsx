import React from 'react';
import { describe, test, expect, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('./api/index.js', () => ({ api: { me: vi.fn() } }));
vi.mock('./pages/LoginPage.jsx', () => ({ default: () => <div>login page</div> }));
vi.mock('./pages/RegisterPage.jsx', () => ({ default: () => <div>register page</div> }));
vi.mock('./pages/ChangePasswordPage.jsx', () => ({ default: () => <div>change password page</div> }));
vi.mock('./pages/HomePage.jsx', () => ({ default: () => <div>home page</div> }));

import { api } from './api/index.js';
import App from './App.jsx';

const mount = () => act(async () => { render(<MemoryRouter><App /></MemoryRouter>); });
const httpError = status => Object.assign(new Error(`HTTP ${status}`), { status });
const USER = { id: 1, username: 'jimmy', isAdmin: false, mustChangePassword: false };

describe('session check on load', () => {
  test('signed in goes to the app', async () => {
    api.me.mockResolvedValue({ user: USER });
    await mount();
    expect(screen.getByText('home page')).toBeTruthy();
  });

  test('a 401 means signed out: show the login page', async () => {
    api.me.mockRejectedValue(httpError(401));
    await mount();
    expect(screen.getByText('login page')).toBeTruthy();
  });

  test('a server error is not "signed out": offer a retry instead of the login page', async () => {
    api.me.mockRejectedValue(httpError(500));
    await mount();
    expect(screen.getByText(/Can't reach the server/)).toBeTruthy();
    expect(screen.queryByText('login page')).toBeNull();
  });

  test('a network failure behaves the same way', async () => {
    api.me.mockRejectedValue(new TypeError('Failed to fetch'));
    await mount();
    expect(screen.getByText(/Can't reach the server/)).toBeTruthy();
    expect(screen.queryByText('login page')).toBeNull();
  });

  test('Try again recovers once the server is back', async () => {
    api.me.mockRejectedValueOnce(httpError(500)).mockResolvedValueOnce({ user: USER });
    await mount();
    await act(async () => { fireEvent.click(screen.getByText('Try again')); });
    expect(screen.getByText('home page')).toBeTruthy();
    expect(screen.queryByText(/Can't reach the server/)).toBeNull();
  });
});
