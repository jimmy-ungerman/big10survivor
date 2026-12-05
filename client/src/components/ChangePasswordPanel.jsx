import React, { useState } from 'react';
import { api } from '../api/index.js';
import { MIN_PASSWORD_LENGTH } from '../../../shared/passwordPolicy.js';

const FIELD = 'w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white placeholder-gray-500 focus:outline-none focus:border-blue-500';

// For a signed-in player to choose a new password. Changing it ends their other
// sessions (this one stays signed in), so say so.
export default function ChangePasswordPanel({ onClose }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    setDone(false);
    if (next !== confirm) return setError('The new passwords do not match');
    if (next.length < MIN_PASSWORD_LENGTH) return setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);

    setSaving(true);
    try {
      await api.changePassword(next, current);
      setCurrent(''); setNext(''); setConfirm('');
      setDone(true);
    } catch (err) {
      setError(err.message || 'Could not update your password');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-gray-900 border-b border-gray-800">
      <form onSubmit={submit} className="max-w-4xl mx-auto px-4 py-4 grid gap-3 sm:grid-cols-3" aria-label="Change password">
        <label className="text-sm text-gray-300">
          Current password
          <input type="password" className={FIELD} value={current} onChange={e => setCurrent(e.target.value)} autoComplete="current-password" required />
        </label>
        <label className="text-sm text-gray-300">
          New password
          <input type="password" className={FIELD} value={next} onChange={e => setNext(e.target.value)} autoComplete="new-password" required />
        </label>
        <label className="text-sm text-gray-300">
          Confirm new password
          <input type="password" className={FIELD} value={confirm} onChange={e => setConfirm(e.target.value)} autoComplete="new-password" required />
        </label>

        <div className="sm:col-span-3 flex flex-wrap items-center gap-3">
          <button type="submit" disabled={saving} className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm disabled:opacity-50">
            {saving ? 'Saving...' : 'Change password'}
          </button>
          <button type="button" onClick={onClose} className="text-sm text-gray-400 hover:text-white">Close</button>
          <span className="text-xs text-gray-500">At least {MIN_PASSWORD_LENGTH} characters. This signs you out of other devices.</span>
        </div>

        {error && <div role="alert" className="sm:col-span-3 text-sm text-red-400">{error}</div>}
        {done && <div role="status" className="sm:col-span-3 text-sm text-green-400">Password updated. Your other devices have been signed out.</div>}
      </form>
    </div>
  );
}
