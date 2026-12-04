import React, { useState } from 'react';
import { api } from '../api/index.js';
import { useAuth } from '../App.jsx';

function formatDeadline(iso) {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}

// Tells a signed-in player where this season stands for them, and is where
// they opt in while sign-ups are open.
export default function SeasonBanner() {
  const { user, setUser } = useAuth();
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState('');
  const { season, joined } = user;

  const join = async () => {
    setJoining(true);
    setError('');
    try {
      const data = await api.joinSeason();
      setUser(data.user);
    } catch (err) {
      setError(err.message || 'Failed to join');
    }
    setJoining(false);
  };

  // Stays up through the off-season, until the admin opens the next year.
  if (season.over) {
    const names = new Intl.ListFormat('en-US').format(season.winners);
    return (
      <div className="bg-amber-950/40 border-b border-amber-800 py-4">
        <div className="max-w-4xl mx-auto px-4 text-center">
          <div className="text-amber-300 font-bold text-lg">
            {names ? `🏆 Congrats ${names}!` : `The ${season.year} season is over.`}
          </div>
          <div className="text-sm text-gray-300 mt-1">
            {season.winners.length > 1 && "It's a tie. "}
            {season.year + 1} will open about a month before kickoff.
          </div>
        </div>
      </div>
    );
  }

  if (joined) return null;

  if (!season.registrationOpen) {
    return (
      <div className="bg-gray-900 border-b border-gray-800 py-3">
        <div className="max-w-4xl mx-auto px-4 text-center text-gray-400 text-sm">
          You're not playing in {season.year}. Sign-ups are closed.
        </div>
      </div>
    );
  }

  return (
    <div className="bg-blue-950/40 border-b border-blue-900 py-4">
      <div className="max-w-4xl mx-auto px-4 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="text-white font-semibold">Playing in {season.year}?</div>
          <div className="text-sm text-gray-400">
            ${season.entryFee} entry · join by {formatDeadline(season.closesAt)}
          </div>
          {error && <div className="text-sm text-red-400 mt-1">{error}</div>}
        </div>
        <button
          onClick={join}
          disabled={joining}
          className="bg-blue-600 hover:bg-blue-500 disabled:bg-blue-800 text-white font-semibold text-sm px-5 py-2 rounded-lg transition-colors"
        >
          {joining ? 'Joining...' : `I'm in for ${season.year}`}
        </button>
      </div>
    </div>
  );
}
