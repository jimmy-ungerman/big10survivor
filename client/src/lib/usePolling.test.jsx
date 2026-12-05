import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePolling } from './usePolling.js';

const setHidden = hidden => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
};
const advance = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('usePolling', () => {
  beforeEach(() => { vi.useFakeTimers(); Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); });
  afterEach(() => vi.useRealTimers());

  test('loads at once, then every interval', async () => {
    const load = vi.fn();
    renderHook(() => usePolling(load, 60_000));
    expect(load).toHaveBeenCalledTimes(1);
    await advance(60_000);
    expect(load).toHaveBeenCalledTimes(2);
    await advance(120_000);
    expect(load).toHaveBeenCalledTimes(4);
  });

  test('does not load while the tab is hidden', async () => {
    const load = vi.fn();
    renderHook(() => usePolling(load, 60_000));
    setHidden(true);
    await advance(10 * 60_000);
    expect(load).toHaveBeenCalledTimes(1);   // only the first load
  });

  test('refreshes the moment the tab comes back, if it missed an update', async () => {
    const load = vi.fn();
    renderHook(() => usePolling(load, 60_000));
    setHidden(true);
    await advance(5 * 60_000);
    setHidden(false);
    expect(load).toHaveBeenCalledTimes(2);   // first load + the catch-up
    await advance(60_000);
    expect(load).toHaveBeenCalledTimes(3);   // and back to the normal rhythm
  });

  test('does not refresh on return if nothing was missed', async () => {
    const load = vi.fn();
    renderHook(() => usePolling(load, 60_000));
    setHidden(true);
    await advance(10_000);                    // hidden for less than one interval
    setHidden(false);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('stops when the component goes away', async () => {
    const load = vi.fn();
    const { unmount } = renderHook(() => usePolling(load, 60_000));
    unmount();
    await advance(10 * 60_000);
    setHidden(true); setHidden(false);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('always calls the latest version of the loader', async () => {
    const first = vi.fn(), second = vi.fn();
    const { rerender } = renderHook(({ load }) => usePolling(load, 60_000), { initialProps: { load: first } });
    rerender({ load: second });
    await advance(60_000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  test('a loader that throws does not break the polling', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue();
    renderHook(() => usePolling(load, 60_000));
    await advance(60_000);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
