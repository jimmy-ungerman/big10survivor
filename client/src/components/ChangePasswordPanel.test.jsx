import React from 'react';
import { describe, test, expect, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

vi.mock('../api/index.js', () => ({ api: { changePassword: vi.fn() } }));
import { api } from '../api/index.js';
import ChangePasswordPanel from './ChangePasswordPanel.jsx';

const mount = (onClose = () => {}) => act(async () => { render(<ChangePasswordPanel onClose={onClose} />); });
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const fill = ({ current = 'old-passphrase', next = 'new-passphrase', confirm = next } = {}) => {
  type('Current password', current); type('New password', next); type('Confirm new password', confirm);
};
const submit = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change password' })); });

describe('ChangePasswordPanel', () => {
  test('sends the new and current passwords, then confirms and clears the fields', async () => {
    api.changePassword.mockResolvedValue({ ok: true });
    await mount();
    fill();
    await submit();
    expect(api.changePassword).toHaveBeenCalledWith('new-passphrase', 'old-passphrase');
    expect(screen.getByRole('status').textContent).toMatch(/Password updated/);
    expect(screen.getByLabelText('Current password').value).toBe('');
    expect(screen.getByLabelText('New password').value).toBe('');
  });

  test('catches a mismatch before sending anything', async () => {
    await mount();
    fill({ next: 'new-passphrase', confirm: 'different-one' });
    await submit();
    expect(screen.getByRole('alert').textContent).toMatch(/do not match/);
    expect(api.changePassword).not.toHaveBeenCalled();
  });

  test('catches a password that is too short before sending anything', async () => {
    await mount();
    fill({ next: 'short' });
    await submit();
    expect(screen.getByRole('alert').textContent).toMatch(/at least 8 characters/);
    expect(api.changePassword).not.toHaveBeenCalled();
  });

  test.each([
    ['a wrong current password', 'Current password is incorrect'],
    ['a rate limit', 'Too many failed attempts. Try again in 12 minutes.'],
  ])('shows the server\'s message for %s and does not claim success', async (_label, message) => {
    api.changePassword.mockRejectedValue(new Error(message));
    await mount();
    fill();
    await submit();
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByLabelText('Current password').value).toBe('old-passphrase'); // kept, so they can retry
  });

  test('a later failed attempt clears the earlier "Password updated" message', async () => {
    api.changePassword.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('Current password is incorrect'));
    await mount();
    fill();
    await submit();
    expect(screen.getByRole('status')).toBeTruthy();
    fill({ current: 'wrong-wrong' });
    await submit();
    expect(screen.getByRole('alert').textContent).toBe('Current password is incorrect');
    expect(screen.queryByRole('status')).toBeNull();            // not both at once
  });

  test('a later attempt that fails validation also clears it', async () => {
    api.changePassword.mockResolvedValue({ ok: true });
    await mount();
    fill();
    await submit();
    fill({ next: 'short' });
    await submit();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  test('Close calls onClose', async () => {
    const onClose = vi.fn();
    await mount(onClose);
    fireEvent.click(screen.getByText('Close'));
    expect(onClose).toHaveBeenCalled();
  });
});
