/**
 * Intervals.icu MCP server — tool definitions.
 *
 * Each tool wraps one or more Intervals.icu endpoints and folds in the
 * coaching-layer logic (structured readiness flags, duplicate detection, week-row
 * note semantics, Plan Builder targets) so the calling agent gets a complete
 * result from a single call. See docs/ for requirements and the decision log.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { IntervalsClient, IntervalsApiError, normalizeActivityId } from "./intervals-client.js";
import type { IntervalsConfig } from "./config.js";
import { fitnessFlags, hrvTrendDown, missingLoadWarning } from "./business.js";
import { addDays, daysAgo, daysFromNow, isMonday, toDateTime, today, weekStartMonday } from "./dates.js";
import { StreamService, parseRef } from "./streams.js";
import {
	alignWindows,
	downsample,
	downsampleRate,
	epochStats,
	peaksNadirs,
	plateaus,
	summarize,
	summaryByOffset,
	thresholdCrossings,
	windowSlice,
	type Series,
	type StatName,
	type StatsResult,
} from "./signal.js";
import { pearson } from "./stats.js";
import { withStrengthLock } from "./mutex.js";
import {
	MAX_START_GAP_SECONDS,
	findDuplicatePairs,
	hasRecordedData,
	isStrengthImport,
	matchSession,
	startGapSeconds,
	strengthFingerprint,
	summarizeStrength,
	type DuplicatePair,
} from "./strength.js";
import * as schemas from "./schemas.js";

const VERSION = "0.1.18";

const INSTRUCTIONS = [
	"Intervals.icu MCP — live access to the athlete's training data and calendar.",
	"",
	"DATE ACCURACY: default date ranges are computed from the server clock (UTC).",
	"For anything date-sensitive, pass explicit ISO dates (YYYY-MM-DD). Verify the",
	"athlete's current date before scheduling.",
	"",
	"BUSINESS RULES baked into write tools:",
	"- Training load is NEVER computed from RPE. For WeightTraining supply",
	"  icu_training_load explicitly (hr_load when heart rate was recorded). For",
	"  Ride/VirtualRide leave it to Intervals.icu (overwriting it corrupts TSS).",
	"- Hevy workouts sync to Intervals.icu by themselves. Update the synced activity",
	"  after a gym session; do not create a second one.",
	"- Tags pass through unchanged.",
	"- Notes can render on the week row via for_week + an exclusive end_date_local.",
].join("\n");

// ── Helpers ──

function text(data: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function toNum(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
	return null;
}

const round1 = (n: number | null): number | null => (n === null ? null : Math.round(n * 10) / 10);
const round2 = (n: number | null): number | null => (n === null ? null : Math.round(n * 100) / 100);
const round3 = (n: number | null): number | null => (n === null ? null : Math.round(n * 1000) / 1000);
const round4 = (n: number | null): number | null => (n === null ? null : Math.round(n * 10000) / 10000);

/** Round the requested statistics of an epoch's per-stream result (3 dp). */
function roundStats(st: StatsResult, names: StatName[]): Record<string, number | null> {
	const out: Record<string, number | null> = {};
	for (const name of names) out[name] = round3((st[name] ?? null) as number | null);
	return out;
}


/** eFTP is carried per-sport in wellness.sportInfo[], not as a top-level field. */
function extractEftp(r: any): number | null {
	const si = r?.sportInfo;
	if (Array.isArray(si) && si.length) {
		const ride = si.find((s: any) => s?.type === "Ride") ?? si[0];
		return toNum(ride?.eftp);
	}
	return toNum(r?.eftp);
}

function pick<T extends Record<string, any>>(obj: T, keys: string[]): Record<string, any> {
	const out: Record<string, any> = {};
	for (const k of keys) if (obj?.[k] !== undefined) out[k] = obj[k];
	return out;
}

function stripNull(obj: Record<string, any>): Record<string, any> {
	const out: Record<string, any> = {};
	for (const [k, v] of Object.entries(obj ?? {})) {
		if (v !== null && v !== undefined) out[k] = v;
	}
	return out;
}

/** Attach a warning to a write result without disturbing its shape when there is none. */
function withWarning(result: any, warning: string | undefined): any {
	return warning ? { ...(result ?? {}), warning } : result;
}

/** The fields that identify an activity in previews and duplicate reports. */
function activityBrief(a: any): Record<string, any> {
	return pick(a, ["id", "name", "type", "source", "start_date_local", "moving_time", "icu_training_load", "kg_lifted", "paired_event_id"]);
}

function pairBrief(p: DuplicatePair) {
	return {
		keep_id: p.keep.id,
		merge_id: p.merge.id,
		start_date_local: p.keep.start_date_local,
		keep_name: p.keep.name,
		merge_name: p.merge.name,
		matched_by: p.matched_by,
	};
}

/** Wellness record's date is stored in its `id` field (YYYY-MM-DD). */
function wellnessDate(r: any): string {
	return r?.id ?? r?.date ?? "";
}

/**
 * Strip a leading `#` from a hex colour. PLAN events require bare hex
 * (e.g. "4caf50", not "#4caf50"); other categories tolerate both. We always
 * send the bare form so a single convention applies everywhere.
 */
function stripHash(color: string): string {
	return color.trim().replace(/^#/, "");
}

const RO = { readOnlyHint: true, idempotentHint: true } as const;
const WRITE = { readOnlyHint: false, idempotentHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true } as const;
const WRITE_IDEM = { readOnlyHint: false, idempotentHint: true } as const;

/**
 * Cycling activity types. Used to split `rides` from everything else
 * (`gymSessions`: WeightTraining, Yoga, and any future ancillary type). A
 * non-cycling activity (e.g. Yoga/IMT) must never land in `rides`, or it
 * contaminates Ride TSS/volume calculations (BUG-03).
 */
const RIDE_TYPES = new Set(["Ride", "VirtualRide"]);
const isRide = (type: unknown): boolean => RIDE_TYPES.has(String(type));

export class IntervalsMcpServer {
	public server: McpServer;
	private client: IntervalsClient;
	private streams: StreamService;

	constructor(config: IntervalsConfig) {
		this.client = new IntervalsClient(config);
		this.streams = new StreamService(this.client);
		this.server = new McpServer({ name: "intervals-mcp", version: VERSION }, { instructions: INSTRUCTIONS });
		this.registerPhase1();
		this.registerPhase2();
		this.registerPhase3();
		this.registerPhase9();
		this.registerPhase10();
		this.registerPhase11();
		this.registerPhase11Part2();
		this.registerPhase12();
	}

	// ── Phase 1 ──

	private registerPhase1(): void {
		this.server.registerTool(
			"get_fitness_metrics",
			{
				description:
					"Retrieve CTL, ATL, TSB, ramp rate and eFTP for a date range from wellness PMC data. Returns a per-date series plus a summary for the most recent date with overreachRisk/fatigueSpike flags.",
				inputSchema: schemas.GetFitnessMetricsInput,
				annotations: RO,
			},
			async (args) => {
				const oldest = args.oldest ?? daysAgo(42);
				const newest = args.newest ?? today();
				const records = (await this.client.listWellness({ oldest, newest })) ?? [];
				const series = records
					.map((r: any) => {
						const ctl = toNum(r.ctl);
						const atl = toNum(r.atl);
						const tsb = toNum(r.tsb) ?? (ctl !== null && atl !== null ? Math.round(ctl - atl) : null);
						return {
							date: wellnessDate(r),
							ctl: round1(ctl),
							atl: round1(atl),
							tsb,
							rampRate: round2(toNum(r.rampRate)),
							eftp: extractEftp(r),
						};
					})
					.sort((a, b) => a.date.localeCompare(b.date));
				const latest = series[series.length - 1];
				const summary = latest
					? { ...latest, ...fitnessFlags(latest.ctl, latest.atl, latest.tsb) }
					: null;
				return text({ summary, series });
			},
		);

		this.server.registerTool(
			"get_training_history",
			{
				description:
					"Recent completed activities with key metrics, split into rides and gymSessions, newest first. Strength sessions include a compact strength summary (exercises and sets) when available. possible_duplicates lists sessions present twice (e.g. a manual entry plus its Hevy import) — count those once, and resolve them with merge_duplicate_activities. Filters out Strava stub activities (null moving_time).",
				inputSchema: schemas.GetTrainingHistoryInput,
				annotations: RO,
			},
			async (args) => {
				const days = args.days ?? 14;
				const acts = (await this.client.listActivities({ oldest: daysAgo(days), newest: today() })) ?? [];
				const fields = [
					"id",
					"name",
					"type",
					"source",
					"start_date_local",
					"moving_time",
					"icu_training_load",
					"average_heartrate",
					"average_cadence",
					"icu_rpe",
					"icu_weighted_avg_watts",
					"kg_lifted",
					"description",
				];
				const valid = acts.filter((a: any) => a.moving_time != null);
				const duplicates = findDuplicatePairs(valid).map(pairBrief);
				const mapped = valid
					.map((a: any): Record<string, any> => {
						const strength = summarizeStrength(a.strength);
						return strength ? { ...pick(a, fields), strength } : pick(a, fields);
					})
					.sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local)));
				return text({
					rides: mapped.filter((a) => isRide(a.type)),
					gymSessions: mapped.filter((a) => !isRide(a.type)),
					...(duplicates.length ? { possible_duplicates: duplicates } : {}),
				});
			},
		);

		this.server.registerTool(
			"get_activity_detail",
			{
				description: "Full detail for a single completed activity (non-null fields only).",
				inputSchema: schemas.GetActivityDetailInput,
				annotations: RO,
			},
			async (args) => {
				const a = await this.client.getActivity(args.activity_id);
				return text(stripNull(a));
			},
		);

		this.server.registerTool(
			"get_events",
			{
				description:
					"Read the planned training calendar for a date range. Defaults to category WORKOUT. Flags completed=true when an event is paired to a completed activity.",
				inputSchema: schemas.GetEventsInput,
				annotations: RO,
			},
			async (args) => {
				const oldest = args.oldest ?? daysAgo(7);
				const newest = args.newest ?? daysFromNow(28);
				const category = args.category ?? "WORKOUT";
				const events = (await this.client.listEvents({ oldest, newest, category })) ?? [];
				const mapped = events.map((e: any) => ({
					id: e.id,
					name: e.name,
					start_date_local: e.start_date_local,
					end_date_local: e.end_date_local ?? null,
					type: e.type,
					description: e.description,
					icu_training_load: e.icu_training_load,
					moving_time: e.moving_time,
					indoor: e.indoor,
					// Note-row presentation fields (meaningful for category NOTE):
					// for_week renders the note on the week row; color is the calendar
					// swatch; end_date_local (above) is the exclusive range end.
					for_week: e.for_week ?? null,
					color: e.color ?? null,
					paired_activity_id: e.paired_activity_id ?? null,
					tags: e.tags ?? null,
					completed: e.paired_activity_id != null,
				}));
				return text(mapped);
			},
		);

		this.server.registerTool(
			"get_wellness",
			{
				description:
					"Wellness data (HRV, sleep, resting HR, weight, mood, etc.) for a date range, with an hrvTrendDown flag (HRV declining 3+ consecutive days).",
				inputSchema: schemas.GetWellnessInput,
				annotations: RO,
			},
			async (args) => {
				const oldest = args.oldest ?? daysAgo(7);
				const newest = args.newest ?? today();
				const records = (await this.client.listWellness({ oldest, newest })) ?? [];
				const mapped = records.map((r: any) => ({
					date: wellnessDate(r),
					hrv: r.hrv ?? null,
					hrvSDNN: r.hrvSDNN ?? null,
					restingHR: r.restingHR ?? null,
					sleepSecs: r.sleepSecs ?? null,
					sleepScore: r.sleepScore ?? null,
					weight: r.weight ?? null,
					ctl: round1(toNum(r.ctl)),
					atl: round1(toNum(r.atl)),
					tsb: toNum(r.tsb) ?? (toNum(r.ctl) !== null && toNum(r.atl) !== null ? Math.round((toNum(r.ctl) as number) - (toNum(r.atl) as number)) : null),
					fatigue: r.fatigue ?? null,
					mood: r.mood ?? null,
					motivation: r.motivation ?? null,
					spO2: r.spO2 ?? null,
					steps: r.steps ?? null,
				}));
				return text({ hrvTrendDown: hrvTrendDown(mapped), records: mapped });
			},
		);

		this.server.registerTool(
			"push_workout",
			{
				description:
					"Write a planned workout to the calendar (category WORKOUT). Load is only set if icu_training_load is supplied. The indoor field is only set if explicitly provided.",
				inputSchema: schemas.PushWorkoutInput,
				annotations: WRITE,
			},
			async (args) => {
				const body: Record<string, unknown> = {
					category: "WORKOUT",
					start_date_local: toDateTime(args.date),
					name: args.name,
					type: args.type,
				};
				if (args.description !== undefined) body.description = args.description;
				if (args.moving_time !== undefined) body.moving_time = args.moving_time;
				if (args.icu_training_load !== undefined) body.icu_training_load = args.icu_training_load;
				if (args.tags !== undefined) body.tags = args.tags;
				if (args.indoor !== undefined) body.indoor = args.indoor;
				return text(withWarning(await this.client.createEvent(body), missingLoadWarning(args)));
			},
		);

		this.server.registerTool(
			"update_event",
			{
				description:
					"Update a planned WORKOUT, NOTE or PLAN event in place (PUT). Accepts an optional color (hex, with or without #; a leading # is stripped — PLAN bars require bare hex) and optional start_date_local / end_date_local to move or resize an event (e.g. shorten a PLAN phase bar). Only supplied fields are changed. NOTE: TARGET events reject PUT (including date changes) — use push_weekly_target or push_sport_targets (delete-then-recreate) to change a TARGET.",
				inputSchema: schemas.UpdateEventInput,
				annotations: WRITE_IDEM,
			},
			async (args) => {
				const body: Record<string, unknown> = {};
				for (const k of ["name", "description", "icu_training_load", "moving_time", "tags", "type"] as const) {
					if ((args as any)[k] !== undefined) body[k] = (args as any)[k];
				}
				// Colour: send bare hex (PLAN convention; valid on all categories).
				if (args.color !== undefined) body.color = stripHash(args.color);
				// Dates: full ISO datetime required on POST/PUT (toDateTime appends
				// midnight). PLAN/WORKOUT/NOTE accept date changes on PUT; TARGET
				// rejects them ("Cannot change TARGET date") — see push_weekly_target.
				if (args.start_date_local !== undefined) body.start_date_local = toDateTime(args.start_date_local);
				if (args.end_date_local !== undefined) body.end_date_local = toDateTime(args.end_date_local);
				if (Object.keys(body).length === 0) {
					throw new Error("No event fields supplied to update (rpe and duration_minutes are not stored).");
				}
				const updated = await this.client.updateEvent(args.event_id, body);
				return text(withWarning(updated, missingLoadWarning({ ...args, type: args.type ?? updated?.type })));
			},
		);

		this.server.registerTool(
			"push_note",
			{
				description:
					"Write a calendar Note (category NOTE). Supports single-day notes and week-row range notes. For a weekly note set for_week=true and end_date_local = start + 7 days (exclusive). Never carries training load.",
				inputSchema: schemas.PushNoteInput,
				annotations: WRITE,
			},
			async (args) => {
				const body: Record<string, unknown> = {
					category: "NOTE",
					start_date_local: toDateTime(args.start_date_local),
					name: args.name,
				};
				if (args.description !== undefined) body.description = args.description;
				if (args.end_date_local !== undefined) body.end_date_local = toDateTime(args.end_date_local);
				if (args.for_week !== undefined) body.for_week = args.for_week;
				if (args.color !== undefined) body.color = args.color;
				if (args.tags !== undefined) body.tags = args.tags;
				return text(await this.client.createEvent(body));
			},
		);

		this.server.registerTool(
			"update_note",
			{
				description:
					"Update an existing calendar Note (category NOTE). NOTE events accept PUT, so this is a direct in-place update (unlike TARGET events). Provide event_id plus any of name, description, color, start_date_local, end_date_local, for_week, tags.",
				inputSchema: schemas.UpdateNoteInput,
				annotations: WRITE_IDEM,
			},
			async (args) => {
				const body: Record<string, unknown> = { category: "NOTE" };
				if (args.name !== undefined) body.name = args.name;
				if (args.description !== undefined) body.description = args.description;
				if (args.color !== undefined) body.color = args.color;
				if (args.start_date_local !== undefined) body.start_date_local = toDateTime(args.start_date_local);
				if (args.end_date_local !== undefined) body.end_date_local = toDateTime(args.end_date_local);
				if (args.for_week !== undefined) body.for_week = args.for_week;
				if (args.tags !== undefined) body.tags = args.tags;
				return text(await this.client.updateEvent(args.event_id, body));
			},
		);

		this.server.registerTool(
			"get_power_curves",
			{
				description:
					"Best power efforts over standard durations for a sport type. NOTE: the athlete power-curves endpoint has required filter params whose semantics need live validation — treat output as provisional until verified.",
				inputSchema: schemas.GetPowerCurvesInput,
				annotations: RO,
			},
			async (args) => {
				const type = args.type ?? "Ride";
				const data = await this.client.listPowerCurves({
					type,
					oldest: args.oldest,
					newest: args.newest,
				});
				const STD = [
					{ duration: "5s", secs: 5 },
					{ duration: "1min", secs: 60 },
					{ duration: "5min", secs: 300 },
					{ duration: "20min", secs: 1200 },
					{ duration: "60min", secs: 3600 },
				];
				const curves = ((data?.list as any[]) ?? []).map((c: any) => {
					const secs: number[] = Array.isArray(c.secs) ? c.secs : [];
					const watts: number[] = Array.isArray(c.watts) ? c.watts : [];
					const wkg: number[] = Array.isArray(c.watts_per_kg) ? c.watts_per_kg : [];
					const points = STD.map((s) => {
						const idx = secs.indexOf(s.secs);
						return {
							duration: s.duration,
							secs: s.secs,
							watts: idx >= 0 ? (toNum(watts[idx]) ?? null) : null,
							watts_per_kg: idx >= 0 ? round2(toNum(wkg[idx])) : null,
						};
					});
					return {
						label: c.label,
						start_date_local: c.start_date_local,
						end_date_local: c.end_date_local,
						weight: c.weight,
						points,
					};
				});
				return text({ type, curves });
			},
		);

		this.server.registerTool(
			"get_training_summary",
			{
				description:
					"Aggregate training load and volume for a period: total/ride/gym hours and load, plus avg_ctl, max_atl, min_tsb from wellness. When the same session exists twice, totals still include both copies and a duplicates block reports how much to subtract.",
				inputSchema: schemas.GetTrainingSummaryInput,
				annotations: RO,
			},
			async (args) => {
				const oldest = args.oldest ?? daysAgo(28);
				const newest = args.newest ?? today();
				const [acts, wellness] = await Promise.all([
					this.client.listActivities({ oldest, newest }),
					this.client.listWellness({ oldest, newest }),
				]);
				const valid = (acts ?? []).filter((a: any) => a.moving_time != null);
				const hours = (list: any[]) => list.reduce((s, a) => s + (toNum(a.moving_time) ?? 0), 0) / 3600;
				const load = (list: any[]) => list.reduce((s, a) => s + (toNum(a.icu_training_load) ?? 0), 0);
				const rides = valid.filter((a: any) => isRide(a.type));
				const gym = valid.filter((a: any) => !isRide(a.type));
				const copies = findDuplicatePairs(valid).map((p) => p.merge);
				const ctls = (wellness ?? []).map((r: any) => toNum(r.ctl)).filter((n): n is number => n !== null);
				const atls = (wellness ?? []).map((r: any) => toNum(r.atl)).filter((n): n is number => n !== null);
				const tsbs = (wellness ?? [])
					.map((r: any) => toNum(r.tsb) ?? (toNum(r.ctl) !== null && toNum(r.atl) !== null ? (toNum(r.ctl) as number) - (toNum(r.atl) as number) : null))
					.filter((n): n is number => n !== null);
				const round2 = (n: number) => Math.round(n * 100) / 100;
				return text({
					oldest,
					newest,
					total_hours: round2(hours(valid)),
					total_load: load(valid),
					ride_hours: round2(hours(rides)),
					gym_hours: round2(hours(gym)),
					avg_ctl: ctls.length ? round2(ctls.reduce((s, n) => s + n, 0) / ctls.length) : null,
					max_atl: atls.length ? Math.max(...atls) : null,
					min_tsb: tsbs.length ? Math.round(Math.min(...tsbs)) : null,
					ride_count: rides.length,
					gym_count: gym.length,
					...(copies.length
						? {
								duplicates: {
									count: copies.length,
									overcounted_hours: round2(hours(copies)),
									overcounted_load: load(copies),
									note: "Included in the gym and total figures above. See merge_duplicate_activities.",
								},
							}
						: {}),
				});
			},
		);
	}

	// ── Phase 2 ──

	private registerPhase2(): void {
		this.server.registerTool(
			"update_activity",
			{
				description:
					"Update a completed activity (e.g. set training load and description after a gym check-in, or structured strength sets). Load is only set if icu_training_load is supplied.",
				inputSchema: schemas.UpdateActivityInput,
				annotations: WRITE_IDEM,
			},
			async (args) => {
				const body: Record<string, unknown> = {};
				for (const k of ["name", "description", "icu_rpe", "icu_training_load", "tags", "type", "kg_lifted", "strength"] as const) {
					if ((args as any)[k] !== undefined) body[k] = (args as any)[k];
				}
				if (Object.keys(body).length === 0) {
					throw new Error("No activity fields supplied to update (rpe and duration_minutes are not stored; use icu_rpe).");
				}
				const write = () => this.client.updateActivity(args.activity_id, body);
				const updated = stripNull(await (body.strength !== undefined ? withStrengthLock(write) : write()));
				return text(withWarning(updated, missingLoadWarning({ ...args, type: args.type ?? updated.type })));
			},
		);

		this.server.registerTool(
			"create_activity",
			{
				description:
					"Create a completed (manual) activity directly, bypassing the UI 'mark as done' step. Sets source=MANUAL. Do not use it for sessions logged in Hevy: those sync on their own, so update the synced activity instead. If an activity already exists for the session, nothing is created unless allow_duplicate:true. Load is only set if icu_training_load is supplied. Link to a planned event via paired_event_id.",
				inputSchema: schemas.CreateActivityInput,
				annotations: WRITE,
			},
			async (args) => {
				if (args.allow_duplicate !== true) {
					const day = args.start_date_local.slice(0, 10);
					const nearby = (await this.client.listActivities({ oldest: addDays(day, -1), newest: addDays(day, 1) })) ?? [];
					const existing = nearby.filter(
						(a: any) =>
							isRide(a.type) === isRide(args.type) &&
							(startGapSeconds(a.start_date_local, args.start_date_local) <= MAX_START_GAP_SECONDS ||
								matchSession(a, args) === "hevy_id"),
					);
					if (existing.length) {
						return text({
							created: false,
							reason: "An activity already exists for this session. Use update_activity on it, or pass allow_duplicate:true to create another.",
							existing: existing.map(activityBrief),
						});
					}
				}
				const body: Record<string, unknown> = {
					name: args.name,
					type: args.type,
					start_date_local: args.start_date_local,
					source: "MANUAL",
				};
				if (args.icu_training_load !== undefined) body.icu_training_load = args.icu_training_load;
				if (args.moving_time !== undefined) body.moving_time = args.moving_time;
				if (args.description !== undefined) body.description = args.description;
				if (args.paired_event_id !== undefined) body.paired_event_id = args.paired_event_id;
				if (args.tags !== undefined) body.tags = args.tags;
				if (args.indoor !== undefined) body.indoor = args.indoor;
				if (args.kg_lifted !== undefined) body.kg_lifted = args.kg_lifted;
				return text(withWarning(await this.client.createManualActivity(body), missingLoadWarning(args)));
			},
		);
	}

	// ── Phase 3 — Plan Builder ──

	private registerPhase3(): void {
		this.server.registerTool(
			"get_weekly_targets",
			{
				description:
					"Read Plan Builder weekly load targets (category TARGET), grouped by week. Each week returns the aggregate load_target (sum across sports), a current_week flag, compliance (on_track/under/over/unknown) vs completed load, and a sport_targets array — one entry per sport TARGET event in the week with its load_target, duration_minutes, distance_m, notes, and its own completed_load + compliance for that sport (Ride targets are credited with both Ride and VirtualRide activities).",
				inputSchema: schemas.GetWeeklyTargetsInput,
				annotations: RO,
			},
			async (args) => {
				const oldest = args.oldest ?? daysAgo(28);
				const newest = args.newest ?? daysFromNow(84);
				const events = (await this.client.listEvents({ oldest, newest, category: "TARGET" })) ?? [];
				const todayStr = today();
				const currentWeekStart = weekStartMonday(todayStr);

				// Group TARGET events by ISO week (Monday). Per-sport targets are
				// separate TARGET events sharing a week (see decision log).
				const byWeek = new Map<string, any[]>();
				for (const e of events) {
					const ws = weekStartMonday(String(e.start_date_local).slice(0, 10));
					if (!byWeek.has(ws)) byWeek.set(ws, []);
					byWeek.get(ws)!.push(e);
				}

				// Completed load per week for started weeks (compliance), both as a
				// week total and split by activity type (for per-sport compliance).
				const startedWeeks = [...byWeek.keys()].filter((w) => w <= todayStr);
				const loadByWeek = new Map<string, number>();
				const loadByWeekType = new Map<string, Map<string, number>>();
				if (startedWeeks.length) {
					const minStart = startedWeeks.sort()[0];
					const acts = (await this.client.listActivities({ oldest: minStart, newest: todayStr })) ?? [];
					for (const a of acts) {
						if (a.moving_time == null) continue;
						const ws = weekStartMonday(String(a.start_date_local).slice(0, 10));
						const l = toNum(a.icu_training_load) ?? 0;
						loadByWeek.set(ws, (loadByWeek.get(ws) ?? 0) + l);
						if (!loadByWeekType.has(ws)) loadByWeekType.set(ws, new Map());
						const m = loadByWeekType.get(ws)!;
						m.set(String(a.type), (m.get(String(a.type)) ?? 0) + l);
					}
				}

				// Completed load for a sport target's type within a week. A Ride target
				// is credited with all cycling-type activities (Ride + VirtualRide);
				// other sports match their exact type.
				const completedForType = (ws: string, type: unknown): number => {
					const m = loadByWeekType.get(ws);
					if (!m) return 0;
					if (isRide(type)) {
						let s = 0;
						for (const rt of RIDE_TYPES) s += m.get(rt) ?? 0;
						return s;
					}
					return m.get(String(type)) ?? 0;
				};

				const classify = (done: number, target: number): string => {
					if (target <= 0) return "unknown";
					const ratio = done / target;
					if (ratio < 0.9) return "under";
					if (ratio > 1.1) return "over";
					return "on_track";
				};
				// Names that are sport types are not phase labels.
				const SPORT_TYPES = new Set([
					"Ride", "VirtualRide", "Run", "Swim", "WeightTraining", "Yoga",
				]);

				const result = [...byWeek.entries()]
					.map(([week_start, evs]) => {
						const started = week_start <= todayStr;
						const sport_targets = evs
							.map((e: any) => {
								const lt = toNum(e.load_target);
								const sportCompleted = started ? Math.round(completedForType(week_start, e.type)) : null;
								return {
									type: e.type ?? null,
									load_target: lt,
									duration_minutes:
										toNum(e.time_target) !== null ? Math.round((toNum(e.time_target) as number) / 60) : null,
									distance_m: toNum(e.distance_target),
									notes: e.description ?? null,
									completed_load: sportCompleted,
									compliance:
										started && lt !== null && lt > 0 ? classify(sportCompleted ?? 0, lt) : "unknown",
								};
							})
							.sort((a, b) => String(a.type).localeCompare(String(b.type)));
						const loadSum = sport_targets.reduce((s, t) => s + (t.load_target ?? 0), 0);
						const load_target = loadSum > 0 ? loadSum : null;
						// Preserve a phase label if an event name is not itself a sport type.
						const phaseEvent = evs.find((e: any) => e.name && !SPORT_TYPES.has(e.name));
						const phase_name = phaseEvent?.name ?? null;
						const completed_load = started ? Math.round(loadByWeek.get(week_start) ?? 0) : null;
						const compliance =
							started && load_target !== null ? classify(completed_load ?? 0, load_target) : "unknown";
						return {
							week_start,
							load_target,
							phase_name,
							current_week: week_start === currentWeekStart,
							completed_load,
							compliance,
							sport_targets,
						};
					})
					.sort((a, b) => a.week_start.localeCompare(b.week_start));
				return text(result);
			},
		);

		this.server.registerTool(
			"push_weekly_target",
			{
				description:
					"Write or update a single weekly load target (category TARGET). start/end dates span the week (end exclusive). Never sets icu_training_load or moving_time. " +
					"Provide event_id to replace an existing Plan Builder target: the Intervals.icu API rejects PUT on TARGET events (HTTP 422 'Cannot change TARGET date'), so an update is done by delete-then-recreate (the recreated event gets a new id).",
				inputSchema: schemas.PushWeeklyTargetInput,
				annotations: WRITE_IDEM,
			},
			async (args) => {
				const body: Record<string, unknown> = {
					category: "TARGET",
					// The API rejects TARGET creation without a type
					// (HTTP 422 "type is required for category TARGET").
					// Plan Builder weekly targets use type "Ride".
					type: "Ride",
					start_date_local: toDateTime(args.week_start),
					end_date_local: toDateTime(addDays(args.week_start, 7)),
					load_target: args.load_target,
				};
				if (args.phase_name !== undefined) body.name = args.phase_name;
				if (args.hours_target !== undefined) body.time_target = Math.round(args.hours_target * 3600);

				if (args.event_id === undefined) {
					return text(await this.client.createEvent(body));
				}

				// TARGET events reject PUT, so replace via delete-then-recreate.
				// Tolerate 404 (already deleted) so the operation is idempotent.
				try {
					await this.client.deleteEvent(args.event_id);
				} catch (e) {
					if (!(e instanceof IntervalsApiError && e.status === 404)) throw e;
				}
				const created = await this.client.createEvent(body);
				return text({ replaced: true, deleted_event_id: args.event_id, created });
			},
		);

		this.server.registerTool(
			"push_sport_targets",
			{
				description:
					"Set per-sport weekly targets for a week. Per-sport breakdown is modelled as separate TARGET events (one per sport), since the API has no nested sport-target field and rejects PUT on TARGET events. This REPLACES all existing TARGET events in the week (delete-then-recreate) with one TARGET per supplied sport, each carrying load_target, duration (time_target), optional distance, and notes (description). Per-sport loads should sum to the intended weekly total. Pass an empty sport_targets array to CLEAR the week (delete all its TARGET events, recreate none) — useful for travel / no-target weeks. NOTE events are never touched.",
				inputSchema: schemas.PushSportTargetsInput,
				annotations: WRITE,
			},
			async (args) => {
				const ws = args.week_start;
				const weekKey = weekStartMonday(ws);
				// Remove existing TARGET events in this week.
				const existing = (await this.client.listEvents({ oldest: ws, newest: addDays(ws, 6), category: "TARGET" })) ?? [];
				const inWeek = existing.filter(
					(e: any) => weekStartMonday(String(e.start_date_local).slice(0, 10)) === weekKey,
				);
				const deleted: number[] = [];
				for (const e of inWeek) {
					try {
						await this.client.deleteEvent(e.id);
						deleted.push(e.id);
					} catch (err) {
						if (!(err instanceof IntervalsApiError && err.status === 404)) throw err;
					}
				}
				// Create one TARGET event per sport.
				const created: any[] = [];
				for (const st of args.sport_targets) {
					const body: Record<string, unknown> = {
						category: "TARGET",
						type: st.type,
						name: st.type,
						start_date_local: toDateTime(ws),
						end_date_local: toDateTime(addDays(ws, 7)),
					};
					if (st.load_target !== undefined) body.load_target = st.load_target;
					if (st.duration_minutes !== undefined) body.time_target = Math.round(st.duration_minutes * 60);
					if (st.distance_m !== undefined) body.distance_target = st.distance_m;
					if (st.notes !== undefined) body.description = st.notes;
					const c = await this.client.createEvent(body);
					created.push({ id: c.id, type: c.type, load_target: c.load_target });
				}
				return text({ week_start: ws, deleted, created_count: created.length, created });
			},
		);

		this.server.registerTool(
			"list_plan_folders",
			{
				description:
					"List workout-plan library folders (id, name, type) so a folder_id can be supplied to apply_plan.",
				inputSchema: schemas.ListPlanFoldersInput,
				annotations: RO,
			},
			async () => {
				const folders = (await this.client.listFolders()) ?? [];
				return text(folders.map((f: any) => pick(f, ["id", "name", "type", "description", "num_workouts"])));
			},
		);

		this.server.registerTool(
			"apply_plan",
			{
				description:
					"Apply a saved workout-plan folder to the calendar at a start date, placing all its workouts. The start date must be a Monday (week boundary).",
				inputSchema: schemas.ApplyPlanInput,
				annotations: WRITE,
			},
			async (args) => {
				const datePart = args.start_date_local.slice(0, 10);
				if (!isMonday(datePart)) {
					throw new Error(`start_date_local must be a Monday (week boundary); got ${datePart}`);
				}
				const start = args.start_date_local.length > 10 ? args.start_date_local : `${datePart}T00:00:00`;
				return text(await this.client.applyPlan({ folder_id: args.folder_id, start_date_local: start }));
			},
		);

		this.server.registerTool(
			"update_sport_settings",
			{
				description:
					"Write athlete sport settings (FTP, indoor FTP, LTHR, max HR, resting HR, power zones, HR zones). " +
					"SAFETY: this changes the foundational parameters behind every zone/TSS/Pw:HR calculation, so it is preview-by-default — " +
					"without confirm:true it returns a diff (current → proposed) and writes NOTHING. Pass confirm:true to commit. " +
					"Only the fields you supply are changed; omitted fields are left untouched. Zone arrays must be 7 strictly-ascending values " +
					"in the same format/order as the record's existing array (HR zones' last value must not exceed max_hr). hr_zones values are zone CEILINGS, not floors: for Z2 to start at 121, the first value is 120. " +
					"A confirmed write is read back; persisted:false means Intervals.icu did not keep the values. resting_hr is athlete-level.",
				inputSchema: schemas.UpdateSportSettingsInput,
				annotations: WRITE_IDEM,
			},
			async (args) => {
				// Locate the sport-settings record whose type list includes the sport.
				const all = (await this.client.listSportSettings()) ?? [];
				const rec = all.find((s: any) => Array.isArray(s.types) && s.types.includes(args.sport));
				if (!rec) {
					const known = all.flatMap((s: any) => s.types ?? []);
					throw new Error(`No sport-settings record matches sport "${args.sport}". Known sports: ${known.join(", ")}`);
				}

				// Validate zone arrays: strictly ascending; HR top ≤ effective max_hr.
				const ensureAscending = (label: string, arr?: number[]) => {
					if (!arr) return;
					for (let i = 1; i < arr.length; i++) {
						if (arr[i] <= arr[i - 1]) {
							throw new Error(`${label} must be strictly ascending; got [${arr.join(", ")}]`);
						}
					}
				};
				ensureAscending("power_zones", args.power_zones);
				ensureAscending("hr_zones", args.hr_zones);
				if (args.hr_zones) {
					const effectiveMaxHr = args.max_hr ?? rec.max_hr;
					const top = args.hr_zones[args.hr_zones.length - 1];
					if (effectiveMaxHr != null && top > effectiveMaxHr) {
						throw new Error(`hr_zones top (${top}) exceeds max_hr (${effectiveMaxHr})`);
					}
				}

				// Build the sport-level diff (only supplied fields).
				const sportFields = ["ftp", "indoor_ftp", "lthr", "max_hr", "power_zones", "hr_zones"] as const;
				const diff: Record<string, { current: unknown; proposed: unknown }> = {};
				const sportBody: Record<string, unknown> = {};
				for (const f of sportFields) {
					const proposed = (args as any)[f];
					if (proposed === undefined) continue;
					sportBody[f] = proposed;
					diff[f] = { current: rec[f] ?? null, proposed };
				}

				// resting_hr is athlete-level (icu_resting_hr), not on the sport record.
				let athleteCurrentResting: number | null = null;
				if (args.resting_hr !== undefined) {
					const athlete = await this.client.getAthlete();
					athleteCurrentResting = athlete?.icu_resting_hr ?? null;
					diff.resting_hr = { current: athleteCurrentResting, proposed: args.resting_hr };
				}

				if (Object.keys(diff).length === 0) {
					throw new Error("No settings fields supplied to update.");
				}

				// Preview-by-default: write nothing unless confirm:true.
				if (args.confirm !== true) {
					return text({
						preview: true,
						note: "No changes written. Re-call with confirm:true to commit.",
						sport: args.sport,
						sport_settings_id: rec.id,
						diff,
					});
				}

				// Commit. Sport-level fields first, then athlete-level resting_hr.
				const result: Record<string, unknown> = { confirmed: true, sport: args.sport, sport_settings_id: rec.id, changed: Object.keys(diff) };
				if (Object.keys(sportBody).length) {
					// HR-zone-only writes are silently dropped upstream (BUG-06), so send
					// the record's current thresholds and zones alongside them.
					const fullBody =
						args.hr_zones !== undefined
							? { ...stripNull(pick(rec, ["ftp", "lthr", "max_hr", "power_zones", "hr_zones"])), ...sportBody }
							: sportBody;
					await this.client.updateSportSettings(rec.id, fullBody);
					// Trust a fresh read, not the PUT response, which has echoed values
					// that were never stored.
					const stored = ((await this.client.listSportSettings()) ?? []).find((s: any) => s.id === rec.id) ?? {};
					const notPersisted = Object.keys(sportBody).filter((f) => JSON.stringify(stored[f]) !== JSON.stringify(sportBody[f]));
					result.persisted = notPersisted.length === 0;
					if (notPersisted.length) result.not_persisted = notPersisted;
					result.sport_settings = pick(stored, ["id", "types", ...sportFields]);
				}
				if (args.resting_hr !== undefined) {
					const updatedAthlete = await this.client.updateAthlete({ icu_resting_hr: args.resting_hr });
					result.icu_resting_hr = updatedAthlete?.icu_resting_hr ?? args.resting_hr;
				}
				return text(result);
			},
		);

		this.server.registerTool(
			"update_activity_type",
			{
				description:
					"Configure an activity type's fitness contribution — its CTL (Fitness) and ATL (Fatigue) multipliers in the athlete's " +
					"Activity Types settings (icu_type_settings). 1.0 = 100% contribution, 0 = excluded. " +
					"SAFETY: preview-by-default — without confirm:true it returns a diff (current → proposed) and writes NOTHING; pass confirm:true to commit. " +
					"The whole icu_type_settings array is read, the entry for `type` merged, and written back via the athlete record (other types untouched). " +
					"NOTE: these factors scale how the type's icu_training_load feeds the PMC; they do NOT change Intervals' HR/power-derived load shown on the calendar day tile.",
				inputSchema: schemas.UpdateActivityTypeInput,
				annotations: WRITE_IDEM,
			},
			async (args) => {
				if (args.ctl_factor === undefined && args.atl_factor === undefined) {
					throw new Error("Provide at least one of ctl_factor / atl_factor.");
				}
				const athlete = await this.client.getAthlete();
				const current: any[] = Array.isArray(athlete?.icu_type_settings) ? athlete.icu_type_settings : [];
				const existing = current.find((e: any) => e.type === args.type);

				const ctlFactor = args.ctl_factor ?? existing?.ctlFactor;
				const atlFactor = args.atl_factor ?? existing?.atlFactor;
				if (ctlFactor === undefined || atlFactor === undefined) {
					throw new Error(
						`No existing override for "${args.type}" to inherit from — provide both ctl_factor and atl_factor.`,
					);
				}
				const proposedEntry = { type: args.type, ctlFactor, atlFactor };

				const diff = {
					[args.type]: {
						current: existing ?? "default (no override)",
						proposed: proposedEntry,
					},
				};

				if (args.confirm !== true) {
					return text({
						preview: true,
						note: "No changes written. Re-call with confirm:true to commit.",
						diff,
					});
				}

				// Merge into the full array (replace the entry for this type, else append).
				const merged = current.filter((e: any) => e.type !== args.type);
				merged.push(proposedEntry);
				const updated = await this.client.updateAthlete({ icu_type_settings: merged });
				const written = (updated?.icu_type_settings ?? merged).find((e: any) => e.type === args.type);
				return text({ confirmed: true, type: args.type, written, icu_type_settings: updated?.icu_type_settings ?? merged });
			},
		);
	}

	// ── Phase 9 — PLAN phase bars ──

	private registerPhase9(): void {
		this.server.registerTool(
			"push_plan_block",
			{
				description:
					"Create a PLAN event — a coloured phase bar that spans the Intervals.icu Plan page above the weekly TARGET rows (e.g. \"Phase 3 — Strength focus\"). The Plan Builder generates these internally; this tool creates them directly. start_date/end_date span the bar (end exclusive: the day AFTER the last visible day). color is bare hex (a leading # is stripped). type is required by the API but cosmetic for PLAN events (default Ride). No training load, no for_week. Low-risk: PLAN events are freely editable/deletable afterwards.",
				inputSchema: schemas.PushPlanBlockInput,
				annotations: WRITE,
			},
			async (args) => {
				const body: Record<string, unknown> = {
					category: "PLAN",
					// The API rejects PLAN/TARGET creation without a type (HTTP 422).
					// The value is cosmetic for PLAN events.
					type: args.type ?? "Ride",
					name: args.name,
					start_date_local: toDateTime(args.start_date),
					end_date_local: toDateTime(args.end_date),
					// PLAN bars require bare hex (no #). Default green.
					color: stripHash(args.color ?? "4caf50"),
				};
				if (args.description !== undefined) body.description = args.description;
				if (args.tags !== undefined) body.tags = args.tags;
				return text(await this.client.createEvent(body));
			},
		);
	}

	// ── Phase 10 — raw activity streams ──

	private registerPhase10(): void {
		this.server.registerTool(
			"get_activity_streams",
			{
				description:
					"Raw per-second time-series (streams) for one completed activity — e.g. smo2, heartrate, watts, cadence, dfa_a1, RMSSD. Returns each requested stream as a sample array at 1 Hz; arrays are positionally aligned (index 0 = second 0; the same index across streams is the same moment). Use this for sub-interval analysis (e.g. standing-bout SmO₂ resaturation, intra-session drift) that the aggregate/detail tools cannot resolve. Stream names are case-sensitive and passed through unchanged (RMSSD is uppercase). Any requested stream the activity does not have is listed under missing_streams. Read-only.",
				inputSchema: schemas.GetActivityStreamsInput,
				annotations: RO,
			},
			async (args) => {
				// Shared, cached fetch (handles the fixed_watts→watts alias and
				// keeps output keyed by the caller's requested names).
				const map = await this.streams.getSources(args.activity_id, args.streams);
				// Null-prototype: keys are caller-supplied stream names, so a plain
				// object would let "__proto__"/"constructor" tamper with the prototype.
				const streams: Record<string, unknown> = Object.create(null);
				const missing: string[] = [];
				let duration = 0;
				for (const name of args.streams) {
					const data = map.get(name) ?? null;
					if (data === null) {
						missing.push(name);
						continue;
					}
					streams[name] = data;
					if (data.length > duration) duration = data.length;
				}

				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					duration_seconds: duration,
					sample_rate_hz: 1,
					streams,
				};
				if (missing.length) result.missing_streams = missing;
				return text(result);
			},
		);
	}

	// ── Phase 11 — Signal Processing Toolkit (reducers) ──

	/**
	 * Combine a stream reference with an optional smooth_window_seconds. Smoothing
	 * is shorthand for a `~mean:N` op on the SOURCE, so combining it with a
	 * reference that already carries ops is ambiguous — it would append a second
	 * op at the end of the chain (double-smoothing, and on the derived stream
	 * rather than the source). That combination is rejected; fold the smoothing
	 * into the handle instead. A plain name with smoothing becomes `name~mean:N`.
	 */
	private smoothedRef(ref: string, smoothWindowSeconds: number | undefined): string {
		if (!smoothWindowSeconds) return ref;
		if (parseRef(ref).ops.length > 0) {
			throw new Error(
				`Pass smooth_window_seconds OR a derived handle with ops, not both — "${ref}" already has ops. ` +
					`Fold the smoothing into the handle (e.g. "${ref}~mean:${smoothWindowSeconds}") if that is intended.`,
			);
		}
		return `${ref}~mean:${smoothWindowSeconds}`;
	}

	/**
	 * Resolve a stream reference (raw name or derived handle), optionally append
	 * a trailing-mean smoothing op, and slice to [start, end). Returns the
	 * windowed values plus the absolute start offset (added back onto event secs)
	 * and the resolved handle. Throws if the source stream is absent.
	 */
	private async windowedStream(
		activityId: string,
		ref: string,
		smoothWindowSeconds: number | undefined,
		startSec: number | undefined,
		endSec: number | undefined,
	): Promise<{ values: Series; start: number; end: number; handle: string }> {
		const fullRef = this.smoothedRef(ref, smoothWindowSeconds);
		const resolved = await this.streams.resolve(activityId, fullRef);
		if (resolved.values == null) {
			throw new Error(`Stream "${ref}" not found on activity ${normalizeActivityId(activityId)}.`);
		}
		const full = resolved.values;
		const start = startSec ?? 0;
		const end = Math.min(endSec ?? full.length, full.length);
		return { values: full.slice(start, end), start, end, handle: resolved.handle };
	}

	/**
	 * The transformed stream a detector actually ran on, for `include_stream`.
	 * Values are positionally aligned with the activity timeline: index 0 is
	 * `start_sec`. Lets the coaching layer inspect the smoothed/derived signal
	 * (e.g. to see the trailing-mean phase lag directly) rather than correct for
	 * it with a formula. Equivalent to extract_segment on the resolved handle.
	 */
	private intermediateStream(w: { values: Series; start: number; end: number; handle: string }) {
		return { handle: w.handle, start_sec: w.start, end_sec: w.end, sample_rate_hz: 1, values: w.values.map((v) => round3(v)) };
	}

	private registerPhase11(): void {
		this.server.registerTool(
			"detect_threshold_crossings",
			{
				description:
					"Event detection: return the times where a stream crosses a threshold value in a given direction. The stream reference may be a raw name (e.g. smo2) or a derived handle (e.g. smo2~mean:10). Optional smooth_window_seconds applies a trailing rolling mean before detection; min_duration_seconds suppresses brief excursions (the stream must stay on the far side that long). Returns only the crossing events, not the array. Read-only.",
				inputSchema: schemas.DetectThresholdCrossingsInput,
				annotations: RO,
			},
			async (args) => {
				const w = await this.windowedStream(args.activity_id, args.stream, args.smooth_window_seconds, args.start_sec, args.end_sec);
				const crossings = thresholdCrossings(w.values, args.threshold, args.direction, args.min_duration_seconds ?? 0).map((c) => ({
					sec: c.sec + w.start,
					direction: c.direction,
					value_at_crossing: round2(c.value_at_crossing),
				}));
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					stream: args.stream,
					resolved_handle: w.handle,
					threshold: args.threshold,
					direction: args.direction,
					start_sec: w.start,
					end_sec: w.end,
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					crossings,
				};
				if (args.include_stream) result.intermediate_stream = this.intermediateStream(w);
				return text(result);
			},
		);

		this.server.registerTool(
			"detect_peaks_nadirs",
			{
				description:
					"Event detection: local maxima (peaks) and/or minima (nadirs) in a stream, filtered by topographic prominence (min value difference from the surrounding baseline) and a minimum separation between same-type events. Use when the crossing value is not known in advance (e.g. find SmO₂ nadirs without onset timestamps). Stream reference may be a raw name or derived handle; optional smoothing applied first. Returns the events only. Read-only.",
				inputSchema: schemas.DetectPeaksNadirsInput,
				annotations: RO,
			},
			async (args) => {
				const w = await this.windowedStream(args.activity_id, args.stream, args.smooth_window_seconds, args.start_sec, args.end_sec);
				const events = peaksNadirs(w.values, args.type, args.min_prominence, args.min_separation_seconds ?? 30).map((e) => ({
					sec: e.sec + w.start,
					type: e.type,
					value: round2(e.value),
					prominence: round2(e.prominence),
				}));
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					stream: args.stream,
					resolved_handle: w.handle,
					type: args.type,
					start_sec: w.start,
					end_sec: w.end,
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					events,
				};
				if (args.include_stream) result.intermediate_stream = this.intermediateStream(w);
				return text(result);
			},
		);

		this.server.registerTool(
			"compute_epoch_stats",
			{
				description:
					"Divide one or more streams into a fixed epoch grid (epoch_seconds) and return summary stats per epoch per stream — the clean way to see drift across a session. exclude_windows drops sample ranges (e.g. standing-bout windows) before stats so they don't contaminate the trend. Each stream reference may be a raw name or derived handle; optional smoothing applied to all. Per-stream n (non-null count) and n_excluded are reported for data-quality assessment. Read-only.",
				inputSchema: schemas.ComputeEpochStatsInput,
				annotations: RO,
			},
			async (args) => {
				const refs = args.streams.map((s) => this.smoothedRef(s, args.smooth_window_seconds));
				const resolvedMap = await this.streams.resolveMany(args.activity_id, refs);
				// Null-prototype: keyed by caller-supplied stream names (see above).
				const streamsMap: Record<string, Series> = Object.create(null);
				const missing: string[] = [];
				args.streams.forEach((name, i) => {
					const rv = resolvedMap.get(refs[i]);
					if (!rv || rv.values == null) {
						missing.push(name);
						streamsMap[name] = [];
					} else {
						streamsMap[name] = rv.values;
					}
				});
				const res = epochStats(streamsMap, args.epoch_seconds, args.stats as StatName[], {
					start: args.start_sec,
					end: args.end_sec,
					excludeWindows: args.exclude_windows,
				});
				// Round numeric stats for compact output.
				const epochs = res.epochs.map((ep) => ({
					start_sec: ep.start_sec,
					end_sec: ep.end_sec,
					stats: Object.fromEntries(
						Object.entries(ep.stats).map(([name, st]) => [
							name,
							{
								n: st.n,
								n_excluded: st.n_excluded,
								...roundStats(st, args.stats as StatName[]),
							},
						]),
					),
				}));
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					epoch_seconds: res.epoch_seconds,
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					epochs,
				};
				if (missing.length) result.missing_streams = missing;
				return text(result);
			},
		);

		this.server.registerTool(
			"compute_correlation_window",
			{
				description:
					"Pearson correlation between two streams over a time window, with an optional lag (offset stream_b by lag_seconds; positive = B lags A). Returns r, the two-tailed p-value, and the non-null sample count n. Pass lag_scan_seconds (an array of lags) to compute all of them in ONE call — returns a `scan` array plus the `best` (strongest |r|), e.g. to find the lag at which an inverse relationship peaks. Stream references may be raw names or derived handles; optional smoothing applied to both before correlating. Read-only.",
				inputSchema: schemas.ComputeCorrelationWindowInput,
				annotations: RO,
			},
			async (args) => {
				const smooth = args.smooth_window_seconds;
				const refA = this.smoothedRef(args.stream_a, smooth);
				const refB = this.smoothedRef(args.stream_b, smooth);
				const [ra, rb] = await Promise.all([
					this.streams.resolve(args.activity_id, refA),
					this.streams.resolve(args.activity_id, refB),
				]);
				if (ra.values == null) throw new Error(`Stream "${args.stream_a}" not found on activity ${normalizeActivityId(args.activity_id)}.`);
				if (rb.values == null) throw new Error(`Stream "${args.stream_b}" not found on activity ${normalizeActivityId(args.activity_id)}.`);
				const av = ra.values;
				const bv = rb.values;
				// Correlate A[t] with B[t+lag] over [start, end), pairwise non-null.
				// windowSlice is the single source of truth for both the correlated
				// series and what include_streams returns, so they cannot diverge.
				const corrAt = (lag: number) => {
					const xs = windowSlice(av, args.start_sec, args.end_sec, 0);
					const ys = windowSlice(bv, args.start_sec, args.end_sec, lag);
					const { n, r, p } = pearson(xs, ys);
					return { lag_seconds: lag, n_samples: n, pearson_r: r === null ? null : round3(r), p_value: p === null ? null : round4(p) };
				};
				const envelope: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					stream_a: args.stream_a,
					stream_b: args.stream_b,
					start_sec: args.start_sec,
					end_sec: args.end_sec,
					smooth_type: smooth ? "trailing_mean" : null,
				};
				// Same windowing corrAt uses, rounded for output — so include_streams
				// returns exactly the series that were correlated (B at +lag).
				const windowed = (arr: Series, offset: number): Series =>
					windowSlice(arr, args.start_sec, args.end_sec, offset).map((v) => round3(v));

				if (args.lag_scan_seconds) {
					const scan = args.lag_scan_seconds.map(corrAt);
					const best =
						scan
							.filter((s) => s.pearson_r !== null)
							.sort((a, b) => Math.abs(b.pearson_r as number) - Math.abs(a.pearson_r as number))[0] ?? null;
					if (args.include_streams) {
						// No single alignment across a scan — return the un-shifted
						// source windows, explicitly labelled. Per-lag aligned pairs are
						// not materialised here.
						envelope.intermediate_streams = {
							lag_applied: false,
							note: "Un-shifted source windows; a lag scan pairs A[t] with B[t+lag] per lag, not materialised here.",
							stream_a: { handle: refA, values: windowed(av, 0) },
							stream_b: { handle: refB, values: windowed(bv, 0) },
						};
					}
					return text({ ...envelope, scan, best });
				}

				const lag = args.lag_seconds ?? 0;
				if (args.include_streams) {
					// Exactly the two series corrAt() correlated: A[t] vs B[t+lag].
					envelope.intermediate_streams = {
						lag_seconds: lag,
						stream_a: { handle: refA, values: windowed(av, 0) },
						stream_b: { handle: refB, lag_seconds: lag, values: windowed(bv, lag) },
					};
				}
				return text({ ...envelope, ...corrAt(lag) });
			},
		);

		this.server.registerTool(
			"detect_plateaus",
			{
				description:
					"Detect sustained stable or elevated periods in a stream (more nuanced than a threshold crossing). method=absolute holds within center ± tolerance; method=relative flags the elevated region value ≥ mean + n_sd·sd computed over the window. min_duration_seconds is the shortest plateau reported. Stream reference may be a raw name or derived handle; optional smoothing applied first. Read-only.",
				inputSchema: schemas.DetectPlateausInput,
				annotations: RO,
			},
			async (args) => {
				if (args.method === "absolute" && (args.center == null || args.tolerance == null)) {
					throw new Error('detect_plateaus: method "absolute" requires center and tolerance.');
				}
				if (args.method === "relative" && args.n_sd == null) {
					throw new Error('detect_plateaus: method "relative" requires n_sd.');
				}
				const w = await this.windowedStream(args.activity_id, args.stream, args.smooth_window_seconds, args.start_sec, args.end_sec);
				const found = plateaus(w.values, {
					method: args.method,
					center: args.center,
					tolerance: args.tolerance,
					n_sd: args.n_sd,
					minDurationSeconds: args.min_duration_seconds,
				}).map((p) => ({
					start_sec: p.start_sec + w.start,
					end_sec: p.end_sec + w.start,
					duration_s: p.duration_s,
					mean_value: round2(p.mean_value),
					sd_value: p.sd_value === null ? null : round2(p.sd_value),
				}));
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					stream: args.stream,
					resolved_handle: w.handle,
					method: args.method,
					start_sec: w.start,
					end_sec: w.end,
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					plateaus: found,
				};
				if (args.include_stream) result.intermediate_stream = this.intermediateStream(w);
				return text(result);
			},
		);
	}

	// ── Phase 11 part 2 — shapers (handle producers) + composite ──

	private registerPhase11Part2(): void {
		this.server.registerTool(
			"smooth_stream",
			{
				description:
					"Produce a trailing rolling-mean DERIVED STREAM from a source stream. By default it does NOT return the array — it returns a deterministic handle (e.g. smo2~mean:10) plus a summary, so the high-fidelity series stays server-side and can be fed to any reducer by reference. Pass return_values:true (and optionally downsample_hz) to also get the values back. The source must be a raw stream name (smoothing a handle that already has ops is rejected). Read-only.",
				inputSchema: schemas.SmoothStreamInput,
				annotations: RO,
			},
			async (args) => {
				const ref = this.smoothedRef(args.stream, args.window_seconds);
				const resolved = await this.streams.resolve(args.activity_id, ref);
				if (resolved.values == null) throw new Error(`Stream "${args.stream}" not found on activity ${normalizeActivityId(args.activity_id)}.`);
				const full = resolved.values;
				const start = args.start_sec ?? 0;
				const end = Math.min(args.end_sec ?? full.length, full.length);
				const seg = full.slice(start, end);
				const s = summarize(seg);
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					handle: resolved.handle,
					source: resolved.source,
					window_seconds: args.window_seconds,
					smooth_type: "trailing_mean",
					start_sec: start,
					end_sec: end,
					length: seg.length,
					n_samples: s.n_samples,
					sample_rate_hz: 1,
					summary: { mean: round2(s.mean), sd: round2(s.sd), min: round2(s.min), max: round2(s.max) },
				};
				if (args.return_values) {
					if (args.downsample_hz) {
						result.values = downsample(seg, args.downsample_hz).map((v) => round2(v));
						result.requested_downsample_hz = args.downsample_hz;
						result.sample_rate_hz = round4(downsampleRate(args.downsample_hz));
					} else {
						result.values = seg.map((v) => round2(v));
					}
				}
				return text(result);
			},
		);

		this.server.registerTool(
			"compute_derivative",
			{
				description:
					"Produce the first and/or second derivative of a stream as DERIVED STREAM(S). Like smooth_stream, returns handle(s) (e.g. smo2~mean:10~d:1) + summary by default; pass return_values:true for the arrays. smooth_window_seconds applies a trailing mean to the SOURCE first (strongly recommended — raw derivatives are noisy). order=1|2|both. Read-only.",
				inputSchema: schemas.ComputeDerivativeInput,
				annotations: RO,
			},
			async (args) => {
				const base = this.smoothedRef(args.stream, args.smooth_window_seconds);
				const orders = args.order === "both" ? [1, 2] : [args.order];
				const start = args.start_sec;
				const end = args.end_sec;
				const derivatives: Record<string, unknown> = Object.create(null);
				for (const ord of orders) {
					const resolved = await this.streams.resolve(args.activity_id, `${base}~d:${ord}`);
					if (resolved.values == null) throw new Error(`Stream "${args.stream}" not found on activity ${normalizeActivityId(args.activity_id)}.`);
					const full = resolved.values;
					const s = start ?? 0;
					const e = Math.min(end ?? full.length, full.length);
					const seg = full.slice(s, e);
					const summ = summarize(seg);
					const entry: Record<string, unknown> = {
						handle: resolved.handle,
						order: ord,
						start_sec: s,
						end_sec: e,
						length: seg.length,
						n_samples: summ.n_samples,
						summary: { mean: round4(summ.mean), sd: round4(summ.sd), min: round4(summ.min), max: round4(summ.max) },
					};
					if (args.return_values) {
						const vals = args.downsample_hz ? downsample(seg, args.downsample_hz) : seg;
						entry.values = vals.map((v) => round4(v));
					}
					derivatives[`d${ord}`] = entry;
				}
				const ds = args.return_values && args.downsample_hz ? args.downsample_hz : undefined;
				return text({
					activity_id: normalizeActivityId(args.activity_id),
					source: parseRef(base).source,
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					sample_rate_hz: round4(ds ? downsampleRate(ds) : 1),
					...(ds ? { requested_downsample_hz: ds } : {}),
					derivatives,
				});
			},
		);

		this.server.registerTool(
			"extract_segment",
			{
				description:
					"Materialise the actual values of one or more streams over a time window — the explicit way to pull raw or smoothed numbers when you need to see them (the other tools return answers, not arrays). Optional smooth_window_seconds and downsample_hz keep the output compact. Each stream reference may be a raw name or a derived handle. Read-only.",
				inputSchema: schemas.ExtractSegmentInput,
				annotations: RO,
			},
			async (args) => {
				const refs = args.streams.map((s) => this.smoothedRef(s, args.smooth_window_seconds));
				const map = await this.streams.resolveMany(args.activity_id, refs);
				const streams: Record<string, unknown> = Object.create(null);
				const missing: string[] = [];
				args.streams.forEach((name, i) => {
					const rv = map.get(refs[i]);
					if (!rv || rv.values == null) {
						missing.push(name);
						return;
					}
					const e = Math.min(args.end_sec, rv.values.length);
					let seg = rv.values.slice(args.start_sec, e);
					if (args.downsample_hz) seg = downsample(seg, args.downsample_hz);
					streams[name] = seg.map((v) => round3(v));
				});
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					window_start_sec: args.start_sec,
					window_end_sec: args.end_sec,
					sample_rate_hz: round4(args.downsample_hz ? downsampleRate(args.downsample_hz) : 1),
					...(args.downsample_hz ? { requested_downsample_hz: args.downsample_hz } : {}),
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					streams,
				};
				if (missing.length) result.missing_streams = missing;
				return text(result);
			},
		);

		this.server.registerTool(
			"align_events_to_stream",
			{
				description:
					"Extract a fixed [onset-pre, onset+post) window of one or more streams around each event onset, returning the aligned per-event matrix. With summary_stats:true also returns the mean/SD response shape across all events per time offset — directly comparable across sessions. Pass TRUE onsets in events_sec; a detector's event sec from a smoothed stream is phase-lagged, so inspect/correct it via that detector's include_stream (or extract_segment on its resolved_handle) first. The capstone for standing-bout / event-response analysis. Read-only.",
				inputSchema: schemas.AlignEventsToStreamInput,
				annotations: RO,
			},
			async (args) => {
				const refs = args.streams.map((s) => this.smoothedRef(s, args.smooth_window_seconds));
				const map = await this.streams.resolveMany(args.activity_id, refs);
				const streamsMap: Record<string, Series> = Object.create(null);
				const missing: string[] = [];
				args.streams.forEach((name, i) => {
					const rv = map.get(refs[i]);
					if (!rv || rv.values == null) {
						missing.push(name);
						streamsMap[name] = [];
					} else {
						streamsMap[name] = rv.values;
					}
				});
				const { length, events } = alignWindows(streamsMap, args.events_sec, args.pre_seconds, args.post_seconds);
				const roundedEvents = events.map((e) => ({
					onset_sec: e.onset_sec,
					windows: Object.fromEntries(Object.entries(e.windows).map(([n, vals]) => [n, vals.map((v) => round3(v))])),
				}));
				const result: Record<string, unknown> = {
					activity_id: normalizeActivityId(args.activity_id),
					streams: args.streams,
					window: { pre_seconds: args.pre_seconds, post_seconds: args.post_seconds, length },
					smooth_type: args.smooth_window_seconds ? "trailing_mean" : null,
					events: roundedEvents,
				};
				if (args.summary_stats) {
					const summary = summaryByOffset(events, args.streams, length);
					result.summary = Object.fromEntries(
						Object.entries(summary).map(([n, s]) => [
							n,
							{ mean_by_offset: s.mean_by_offset.map((v) => round3(v)), sd_by_offset: s.sd_by_offset.map((v) => round3(v)) },
						]),
					);
				}
				if (missing.length) result.missing_streams = missing;
				return text(result);
			},
		);
	}

	// ── Phase 12 — deletes, sport-settings read, duplicate merge ──

	private registerPhase12(): void {
		this.server.registerTool(
			"delete_event",
			{
				description:
					"Delete one planned calendar event (WORKOUT, NOTE, PLAN or TARGET). Preview-by-default: without confirm:true it returns the event and deletes NOTHING. " +
					"An event paired to a completed activity is refused unless force:true is also passed. Does not delete activities — see delete_activity.",
				inputSchema: schemas.DeleteEventInput,
				annotations: DESTRUCTIVE,
			},
			async (args) => {
				const notFound = { deleted: false, event_id: args.event_id, reason: "not found" };
				let event: any;
				try {
					event = await this.client.getEvent(args.event_id);
				} catch (e) {
					if (e instanceof IntervalsApiError && e.status === 404) return text(notFound);
					throw e;
				}
				// paired_activity_id is undocumented and only confirmed on the list
				// endpoint, so fall back to that before concluding "not completed".
				let pairedId = event?.paired_activity_id ?? null;
				if (pairedId === null && event?.start_date_local) {
					const day = String(event.start_date_local).slice(0, 10);
					const listed = (await this.client.listEvents({ oldest: day, newest: day })) ?? [];
					pairedId = listed.find((e: any) => e.id === args.event_id)?.paired_activity_id ?? null;
				}
				const brief = {
					...pick(event ?? {}, ["id", "category", "name", "type", "start_date_local", "end_date_local", "icu_training_load", "description"]),
					completed: pairedId !== null,
					paired_activity_id: pairedId,
				};
				const needsForce = pairedId !== null && args.force !== true;
				if (args.confirm !== true) {
					return text({ preview: true, note: "Nothing deleted. Re-call with confirm:true to delete.", requires_force: pairedId !== null, event: brief });
				}
				if (needsForce) {
					return text({ deleted: false, event_id: args.event_id, reason: "Event is paired to a completed activity; pass force:true to delete it anyway.", event: brief });
				}
				try {
					await this.client.deleteEvent(args.event_id);
				} catch (e) {
					if (e instanceof IntervalsApiError && e.status === 404) return text(notFound);
					throw e;
				}
				return text({ deleted: true, event_id: args.event_id, event: brief });
			},
		);

		this.server.registerTool(
			"get_sport_settings",
			{
				description:
					"Current sport settings for every sport group: FTP, indoor FTP, LTHR, max HR, power zones and HR zones, plus athlete-level resting_hr. " +
					"Read these at point of use rather than relying on remembered values, and to verify update_sport_settings. power_zones are % of FTP; hr_zones are zone CEILINGS in bpm.",
				inputSchema: schemas.GetSportSettingsInput,
				annotations: RO,
			},
			async () => {
				const [records, athlete] = await Promise.all([this.client.listSportSettings(), this.client.getAthlete()]);
				return text({
					resting_hr: athlete?.icu_resting_hr ?? null,
					sport_settings: (records ?? []).map((r: any) =>
						pick(r, ["id", "types", "ftp", "indoor_ftp", "lthr", "max_hr", "power_zones", "power_zone_names", "hr_zones", "hr_zone_names"]),
					),
				});
			},
		);

		this.server.registerTool(
			"delete_activity",
			{
				description:
					"Delete one completed activity. Preview-by-default: without confirm:true it returns the activity and deletes NOTHING. " +
					"An activity with recorded sensor data, paired to a planned event, or returned with incomplete details (Strava stubs) is refused unless force:true is also passed. For a session that exists twice, use merge_duplicate_activities instead so its sets are kept.",
				inputSchema: schemas.DeleteActivityInput,
				annotations: DESTRUCTIVE,
			},
			async (args) => {
				const activity = await this.client.getActivity(args.activity_id);
				const risks: string[] = [];
				// Strava activities come back as a stub, so absent fields prove nothing.
				if (activity?.moving_time == null) risks.push("returned incomplete details (e.g. a Strava stub), so sensor data and event links cannot be ruled out");
				if (hasRecordedData(activity)) risks.push("has recorded sensor data");
				if (activity?.paired_event_id != null) risks.push("is paired to a planned event");
				const brief = activityBrief(activity ?? {});
				if (args.confirm !== true) {
					return text({ preview: true, note: "Nothing deleted. Re-call with confirm:true to delete.", requires_force: risks.length > 0, risks, activity: brief });
				}
				if (risks.length && args.force !== true) {
					return text({ deleted: false, reason: `Activity ${risks.join(" and ")}; pass force:true to delete it anyway.`, activity: brief });
				}
				await this.client.deleteActivity(args.activity_id);
				return text({ deleted: true, activity: brief });
			},
		);

		this.server.registerTool(
			"merge_duplicate_activities",
			{
				description:
					"Resolve gym sessions that exist twice because a manual entry was not matched to its Hevy import. Without pairs it scans oldest..newest and lists the duplicates, changing nothing. " +
					"With pairs + confirm:true it copies the sets onto keep_id, verifies them by reading the activity back, checks that its load, description and event link are unchanged, and only then deletes merge_id. " +
					"keep_id keeps its name, notes, load and weight lifted (weight is filled in only if empty). Stops at the first pair that fails. Merge ONE pair first and check it before doing the rest; at most 25 pairs per call.",
				inputSchema: schemas.MergeDuplicateActivitiesInput,
				annotations: DESTRUCTIVE,
			},
			async (args) => {
				if (!args.pairs) {
					if (args.confirm === true) {
						throw new Error("confirm:true requires explicit pairs. Scan first, then pass the pairs to merge.");
					}
					const oldest = args.oldest ?? daysAgo(28);
					const newest = args.newest ?? today();
					const acts = ((await this.client.listActivities({ oldest, newest })) ?? []).filter((a: any) => a.moving_time != null);
					const pairs = findDuplicatePairs(acts);
					return text({ preview: true, oldest, newest, count: pairs.length, pairs: pairs.map(pairBrief) });
				}

				const ids = args.pairs.flatMap((p) => [normalizeActivityId(p.keep_id), normalizeActivityId(p.merge_id)]);
				if (new Set(ids).size !== ids.length) throw new Error("Each activity may appear only once across pairs.");

				const results: Record<string, unknown>[] = [];
				for (const pair of args.pairs) {
					try {
						// Locked across sessions: concurrent merges into one activity could
						// each verify their own copy and then delete both imports.
						results.push(await withStrengthLock(() => this.mergePair(pair.keep_id, pair.merge_id, args.confirm === true)));
					} catch (e) {
						results.push({ ...pair, status: "failed", error: e instanceof Error ? e.message : String(e) });
						if (args.confirm === true) break;
					}
				}
				return text({
					preview: args.confirm !== true,
					merged: results.filter((r) => r.status === "merged").length,
					failed: results.filter((r) => r.status === "failed").length,
					not_attempted: args.pairs.length - results.length,
					results,
				});
			},
		);
	}

	/**
	 * Merge one imported strength activity into the activity being kept. The
	 * delete is last and happens only after a fresh read proves the copy; every
	 * earlier failure leaves both activities in place, and a re-run resumes.
	 */
	private async mergePair(keepId: string, mergeId: string, confirm: boolean): Promise<Record<string, unknown>> {
		const [keep, source] = await Promise.all([this.client.getActivity(keepId), this.client.getActivity(mergeId)]);

		if (!isStrengthImport(source)) throw new Error(`${mergeId} is not a Hevy import (source ${source?.source ?? "unknown"}).`);
		if (!source.strength?.exercises?.length) throw new Error(`${mergeId} has no exercises to copy.`);
		if (hasRecordedData(source)) throw new Error(`${mergeId} has recorded sensor data that a merge would lose.`);
		const matched_by = matchSession(source, keep);
		if (!matched_by) throw new Error(`${keepId} and ${mergeId} do not look like the same session.`);

		if (keep.paired_event_id != null && source.paired_event_id != null && keep.paired_event_id !== source.paired_event_id) {
			throw new Error(
				`${keepId} and ${mergeId} are paired to different planned events (${keep.paired_event_id} and ${source.paired_event_id}); resolve that before merging.`,
			);
		}

		const wanted = strengthFingerprint(source.strength);
		const alreadyCopied = strengthFingerprint(keep.strength) === wanted;
		if (keep.strength?.exercises?.length && !alreadyCopied) {
			throw new Error(`${keepId} already has different strength data; not overwriting it.`);
		}

		const body: Record<string, unknown> = {};
		if (!alreadyCopied) body.strength = source.strength;
		if (!keep.kg_lifted && source.kg_lifted) body.kg_lifted = source.kg_lifted;
		if (keep.paired_event_id == null && source.paired_event_id != null) body.paired_event_id = source.paired_event_id;

		const summary = {
			keep_id: keep.id,
			merge_id: source.id,
			start_date_local: keep.start_date_local,
			name: keep.name,
			matched_by,
			total_sets: summarizeStrength(source.strength)?.total_sets,
			fields_copied: Object.keys(body),
			kg_lifted: { keep: keep.kg_lifted ?? null, hevy: source.kg_lifted ?? null },
		};
		if (!confirm) return { ...summary, status: "ready" };

		if (Object.keys(body).length) await this.client.updateActivity(keepId, body);

		const after = await this.client.getActivity(keepId);
		if (strengthFingerprint(after?.strength) !== wanted) {
			throw new Error("The sets did not read back correctly from the kept activity; the Hevy copy was NOT deleted.");
		}
		const expected: Record<string, any> = { ...keep, ...body };
		const changed = ["name", "description", "icu_training_load", "icu_rpe", "kg_lifted", "paired_event_id"]
			// An empty weight may legitimately be derived from the sets we just wrote.
			.filter((f) => !(f === "kg_lifted" && !expected[f]))
			.filter((f) => (after[f] ?? null) !== (expected[f] ?? null))
			.map((f) => `${f} (${JSON.stringify(expected[f] ?? null)} → ${JSON.stringify(after[f] ?? null)})`);
		if (changed.length) {
			throw new Error(`Copying the sets also changed the kept activity: ${changed.join("; ")}. The Hevy copy was NOT deleted.`);
		}

		await this.client.deleteActivity(mergeId);
		return { ...summary, status: "merged" };
	}
}
