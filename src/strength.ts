/**
 * Strength-session helpers: compact rendering of the Intervals.icu `strength`
 * object, and detection of the same session recorded twice.
 *
 * Intervals.icu imports Hevy workouts natively (source HEVY) and merges them into
 * a matching watch/file/Strava recording. Activities created through the API
 * (source MANUAL) have been observed NOT to be matched, leaving two activities for
 * one session. Everything here is pure; the merge itself lives in server.ts.
 */

/** Upstream's own matching rule: starts within 5 minutes, durations within ~20%. */
export const MAX_START_GAP_SECONDS = 300;
const MIN_DURATION_RATIO = 0.8;

const isCycling = (type: unknown): boolean => type === "Ride" || type === "VirtualRide";

/** An imported, sets-only activity (no recording of its own). */
export function isStrengthImport(a: any): boolean {
	return a?.source === "HEVY";
}

/** True when the activity carries sensor data that deleting it would lose. */
export function hasRecordedData(a: any): boolean {
	return a?.has_heartrate === true || (Array.isArray(a?.stream_types) && a.stream_types.length > 0);
}

/** Seconds for a local ISO datetime; any offset suffix is ignored. NaN if unparseable. */
function localSeconds(value: unknown): number {
	const s = String(value ?? "").slice(0, 19);
	return Date.parse(s.length === 10 ? `${s}T00:00:00Z` : `${s}Z`) / 1000;
}

/** Absolute gap between two local start times in seconds (NaN if either is unparseable). */
export function startGapSeconds(a: unknown, b: unknown): number {
	return Math.abs(localSeconds(a) - localSeconds(b));
}

export type MatchBasis = "hevy_id" | "time";

/**
 * Decide whether `imported` is the same session as `other`. A Hevy workout id
 * quoted in the other activity's description is conclusive; otherwise fall back to
 * the start/duration rule.
 */
export function matchSession(imported: any, other: any): MatchBasis | null {
	if (!isStrengthImport(imported) || isStrengthImport(other)) return null;
	if (isCycling(other?.type)) return null;
	const externalId = imported.strength?.external_id ?? imported.external_id;
	if (externalId && String(other?.description ?? "").includes(String(externalId))) return "hevy_id";

	const gap = startGapSeconds(imported.start_date_local, other?.start_date_local);
	if (!(gap <= MAX_START_GAP_SECONDS)) return null;
	const a = Number(imported.moving_time);
	const b = Number(other?.moving_time);
	if (!(a > 0) || !(b > 0)) return null;
	return Math.min(a, b) / Math.max(a, b) >= MIN_DURATION_RATIO ? "time" : null;
}

export type DuplicatePair = { keep: any; merge: any; matched_by: MatchBasis };

/**
 * Pair each import with at most one other activity. Id matches are assigned
 * before time matches, then by closest start, so back-to-back sessions can't
 * steal each other's partner.
 */
export function findDuplicatePairs(activities: any[]): DuplicatePair[] {
	const candidates: (DuplicatePair & { gap: number })[] = [];
	for (const merge of activities.filter(isStrengthImport)) {
		for (const keep of activities) {
			const matched_by = matchSession(merge, keep);
			if (matched_by) {
				candidates.push({ keep, merge, matched_by, gap: startGapSeconds(merge.start_date_local, keep.start_date_local) });
			}
		}
	}
	const rank = (c: DuplicatePair) => (c.matched_by === "hevy_id" ? 0 : 1);
	candidates.sort((x, y) => rank(x) - rank(y) || x.gap - y.gap);
	const used = new Set<unknown>();
	const pairs: DuplicatePair[] = [];
	for (const { keep, merge, matched_by } of candidates) {
		if (used.has(keep.id) || used.has(merge.id)) continue;
		used.add(keep.id);
		used.add(merge.id);
		pairs.push({ keep, merge, matched_by });
	}
	return pairs.sort((x, y) => String(x.keep.start_date_local).localeCompare(String(y.keep.start_date_local)));
}

/** e.g. "warmup 10 @ 10 kg", "12 @ 22.3 kg RPE 7.5", "40 m @ 19.5 kg", "60 s". */
function formatSet(s: any): string {
	const amount: string[] = [];
	if (s.reps != null) amount.push(String(s.reps));
	if (s.meters != null) amount.push(`${s.meters} m`);
	if (s.seconds != null) amount.push(`${s.seconds} s`);
	let out = amount.join(" / ") || "set";
	if (s.type && s.type !== "normal") out = `${s.type} ${out}`;
	if (s.kg != null) out += ` @ ${s.kg} kg`;
	if (s.rpe != null) out += ` RPE ${s.rpe}`;
	return out;
}

/** Compact strength summary for list views; null when there are no exercises. */
export function summarizeStrength(strength: any) {
	const exercises = strength?.exercises;
	if (!Array.isArray(exercises) || exercises.length === 0) return null;
	return {
		total_sets: exercises.reduce((n: number, e: any) => n + (e.sets?.length ?? 0), 0),
		exercises: exercises.map((e: any) => ({
			name: e.name,
			...(e.per_side ? { per_side: true } : {}),
			sets: (e.sets ?? []).map(formatSet).join(", "),
		})),
	};
}

/** Canonical view of what was lifted, used to verify a copy before deleting its source. */
export function strengthFingerprint(strength: any): string {
	return JSON.stringify(
		(strength?.exercises ?? []).map((e: any) => [
			e.external_id ?? e.id ?? e.name ?? null,
			e.measure ?? null,
			e.per_side ?? false,
			e.superset ?? null,
			e.rest ?? null,
			e.note ?? null,
			(e.sets ?? []).map((s: any) => [
				s.type ?? "normal",
				s.reps ?? null,
				s.kg ?? null,
				s.meters ?? null,
				s.seconds ?? null,
				s.rpe ?? null,
			]),
		]),
	);
}
