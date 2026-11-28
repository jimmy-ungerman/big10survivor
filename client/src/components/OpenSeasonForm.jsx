import React, { useState } from 'react';
import { api } from '../api/index.js';
import { useAuth } from '../App.jsx';

const INPUT_CLASS = 'w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500';

// Admin control for starting the next season. Shown only once the current one
// is over, and asks for a second click because it can't be undone from the app.
export default function OpenSeasonForm() {
  const { user, setUser } = useAuth();
  const year = user.season.year + 1;
  const [entryFee, setEntryFee] = useState(String(user.season.entryFee));
  const [closesAt, setClosesAt] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setOpening(true);
    try {
      await api.openSeason({
        entryFee: Number(entryFee),
        closesAt: closesAt ? new Date(closesAt).toISOString() : undefined,
      });
      const data = await api.me();
      setUser(data.user);
    } catch (err) {
      setError(err.message || `Failed to open ${year}`);
      setConfirming(false);
      setOpening(false);
    }
  };

  return (
    <form onSubmit={submit} className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-white">Open the {year} season</h3>
        <p className="text-xs text-gray-500 mt-0.5">
          Players can then join. The {user.season.year} standings leave the app (the data is kept).
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-gray-400 space-y-1">
          <span>Entry fee ($)</span>
          <input
            type="number" min="0" step="1" required
            value={entryFee}
            onChange={e => { setEntryFee(e.target.value); setConfirming(false); }}
            className={INPUT_CLASS}
          />
        </label>
        <label className="text-xs text-gray-400 space-y-1">
          <span>Sign-ups close (blank = first kickoff)</span>
          <input
            type="datetime-local"
            value={closesAt}
            onChange={e => { setClosesAt(e.target.value); setConfirming(false); }}
            className={INPUT_CLASS}
          />
        </label>
      </div>
      {error && <div className="text-sm text-red-400">{error}</div>}
      <button
        type="submit"
        disabled={opening}
        className={`text-sm px-4 py-2 rounded-lg text-white font-semibold transition-colors disabled:opacity-50 ${
          confirming ? 'bg-amber-600 hover:bg-amber-500' : 'bg-blue-600 hover:bg-blue-500'
        }`}
      >
        {opening ? 'Opening...' : confirming ? `Confirm: open ${year}` : `Open ${year}`}
      </button>
    </form>
  );
}
