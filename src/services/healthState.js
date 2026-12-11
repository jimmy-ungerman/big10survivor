// Per-process job timestamps for /api/status. A probe describes this pod, so these stay
// in memory and are not shared across replicas.

const NAMES = ['scores', 'picks', 'seeding'];

const blankJob = () => ({ lastSuccessAt: null, lastErrorAt: null });
const jobs = Object.fromEntries(NAMES.map(name => [name, blankJob()]));

export function recordJobSuccess(name) {
  jobs[name].lastSuccessAt = new Date().toISOString();
}

export function recordJobFailure(name) {
  jobs[name].lastErrorAt = new Date().toISOString();
}

export function resetJobHealth() {
  for (const name of NAMES) jobs[name] = blankJob();
}

export function getJobHealth() {
  return Object.fromEntries(NAMES.map(name => [name, { ...jobs[name] }]));
}

// Degraded only when a job's most recent attempt failed. An earlier error that a later
// run recovered from leaves the pod healthy. ISO timestamps compare as strings.
export function jobsDegraded() {
  return Object.values(jobs).some(job =>
    job.lastErrorAt && (!job.lastSuccessAt || job.lastErrorAt > job.lastSuccessAt)
  );
}
