/**
 * Process-wide serialisation of strength writes. Each MCP session has its own
 * server instance, so the lock lives at module level. It covers this process only:
 * edits made in Intervals.icu, or by a second pod during a rollout, are not blocked.
 */

let tail: Promise<unknown> = Promise.resolve();

/** Run `fn` after every previously queued call has settled. */
export function withStrengthLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = tail.then(fn);
	tail = run.catch(() => undefined);
	return run;
}
