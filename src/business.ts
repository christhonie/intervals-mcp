/**
 * Coaching-layer business logic embedded in the server so the calling agent
 * never has to do arithmetic or multi-step orchestration. These rules are the
 * primary reason this server exists over a generic API wrapper.
 *
 * See docs decision log and the project handover for provenance.
 */

/**
 * Rule 1 (WeightTraining load = rpe × minutes × 0.15) is RETIRED: it overstated
 * gym load 2–4× against heart-rate-based load and inflated CTL/ATL. Load is never
 * derived from RPE. Callers that still send rpe + duration_minutes without a load
 * get this warning so the missing load is visible rather than silently absent.
 */
export function missingLoadWarning(ctx: {
	type?: string;
	rpe?: number;
	duration_minutes?: number;
	icu_training_load?: number;
}): string | undefined {
	if (ctx.type !== "WeightTraining" || ctx.icu_training_load !== undefined) return undefined;
	if (ctx.rpe === undefined || ctx.duration_minutes === undefined) return undefined;
	return (
		"No training load was written: load is no longer computed from rpe + duration_minutes. " +
		"Supply icu_training_load explicitly (the activity's hr_load when heart rate was recorded, otherwise a calibrated estimate)."
	);
}

/** Structured readiness flags derived from PMC values for the most recent record. */
export function fitnessFlags(ctl?: number | null, atl?: number | null, tsb?: number | null) {
	return {
		// Negative TSB below −15 indicates accumulated fatigue / overreaching risk.
		overreachRisk: typeof tsb === "number" ? tsb < -15 : false,
		// Acute load spiking well above chronic load.
		fatigueSpike:
			typeof atl === "number" && typeof ctl === "number" ? atl > ctl + 10 : false,
	};
}

/**
 * hrvTrendDown — true when HRV has declined over 3+ consecutive days within the
 * supplied (date-ascending) series. Records without an hrv value are skipped.
 */
export function hrvTrendDown(records: { date?: string; hrv?: number | null }[]): boolean {
	const series = records
		.filter((r) => typeof r.hrv === "number")
		.sort((a, b) => String(a.date).localeCompare(String(b.date)));
	let consecutiveDeclines = 0;
	for (let i = 1; i < series.length; i++) {
		if ((series[i].hrv as number) < (series[i - 1].hrv as number)) {
			consecutiveDeclines++;
			if (consecutiveDeclines >= 3) return true;
		} else {
			consecutiveDeclines = 0;
		}
	}
	return false;
}
