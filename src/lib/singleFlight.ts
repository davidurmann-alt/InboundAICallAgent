/**
 * Wraps a periodic async job so a tick that fires while the previous run is still in
 * flight is SKIPPED rather than run concurrently (Phase 3 B1). The CRM recovery sweeps
 * run on a fixed interval but one run can take longer than the interval (up to a batch
 * of items × CRM timeouts); overlapping runs would re-drive the same items concurrently
 * — and inquiry redelivery has no claim, so it could POST the same inquiry twice.
 * Never throws: the job's own error handling stays in charge.
 */
export function singleFlight(job: () => Promise<unknown>): () => Promise<boolean> {
  let running = false;
  return async () => {
    if (running) return false;
    running = true;
    try {
      await job();
      return true;
    } catch {
      return true; // the job ran (and failed); its own logging reports why
    } finally {
      running = false;
    }
  };
}
