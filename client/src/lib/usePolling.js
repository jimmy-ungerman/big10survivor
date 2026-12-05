import { useEffect, useRef } from 'react';

// Runs `load` now and then every `intervalMs`, but not while the tab is hidden: a
// background tab was refreshing every minute for nobody. If an update was skipped
// while hidden, it runs as soon as the tab is visible again, so what you come back
// to is current.
export function usePolling(load, intervalMs) {
  // Always call the latest loader without restarting the timer when it changes.
  const latest = useRef(load);
  latest.current = load;

  useEffect(() => {
    let missed = false;
    const run = () => { Promise.resolve(latest.current()).catch(() => {}); };

    run();
    const timer = setInterval(() => {
      if (document.hidden) { missed = true; return; }
      run();
    }, intervalMs);

    const onVisibilityChange = () => {
      if (!document.hidden && missed) { missed = false; run(); }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [intervalMs]);
}
