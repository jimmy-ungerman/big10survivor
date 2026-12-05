// Orderly shutdown for SIGTERM/SIGINT (a pod being replaced, Ctrl-C in dev):
// stop accepting connections and let in-flight requests finish, stop the cron
// jobs and wait for a running one, close the database (checkpointing its WAL),
// then exit. As PID 1 in a container Node ignores SIGTERM unless handled, so
// without this every restart was a hard kill after the grace period.
//
// If something hangs, a timer force-exits after `timeoutMs` (still closing the
// database) so the process can never outlive its grace period. The default is
// under Docker's 10-second stop timeout, which would otherwise SIGKILL us first.
export function createShutdown({ server, stopJobs, closeDb, exit = process.exit, timeoutMs = 8_000, log = console }) {
  let started = null;
  let exited = false;
  let exitCode = 0;

  const finish = code => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  const closeDbQuietly = () => {
    try { closeDb(); } catch (err) { log.error('Closing the database failed:', err); }
  };

  return function shutdown(reason, code = 0) {
    // A fatal error arriving while a signal-initiated shutdown is already
    // draining must still make the process exit non-zero. Cleanup runs once.
    if (code) exitCode = code;
    if (started) return started;
    log.log(`Shutting down (${reason})...`);

    const timer = setTimeout(() => {
      log.error(`Shutdown did not finish within ${timeoutMs}ms; forcing exit.`);
      closeDbQuietly();
      finish(1);
    }, timeoutMs);
    timer.unref?.();

    started = (async () => {
      try {
        const httpClosed = new Promise(resolve => {
          server.close(() => resolve());
          server.closeIdleConnections?.(); // keep-alive sockets would otherwise hold close() open
        });
        // Stop the cron jobs now, not after the last request drains: a tick that
        // fired during the drain would start new work and eat the grace period.
        await Promise.all([httpClosed, stopJobs()]);
        closeDbQuietly();
        clearTimeout(timer);
        finish(exitCode);
      } catch (err) {
        log.error('Error during shutdown:', err);
        closeDbQuietly();
        clearTimeout(timer);
        finish(1);
      }
    })();
    return started;
  };
}
