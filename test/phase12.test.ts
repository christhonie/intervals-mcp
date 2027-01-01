/**
 * Phase 12 — drives the registered tools through a real MCP client against an
 * in-memory fake of the Intervals.icu REST API (global fetch), so assertions are
 * about the requests actually sent and the state left behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IntervalsMcpServer } from "../src/server.js";
import { findDuplicatePairs, summarizeStrength } from "../src/strength.js";

const HEVY_ID = "aaaaaaaa-0000-0000-0000-000000000001";
const strength = (id = HEVY_ID) => ({
	source: "HEVY",
	external_id: id,
	exercises: [
		{ name: "Goblet Squat", external_id: "X1", sets: [{ type: "warmup", reps: 10, kg: 10 }, { reps: 12, kg: 16.5, rpe: 7.5, done_at: 42 }] },
		{ name: "Carry", per_side: true, sets: [{ meters: 40, kg: 19.5 }] },
	],
});
const manual = (o = {}) => ({
	id: "i1", name: "Legs", type: "WeightTraining", source: "MANUAL", start_date_local: "2026-12-07T18:51:36",
	moving_time: 2646, icu_training_load: 23, kg_lifted: 4000, description: "notes", paired_event_id: 7, ...o,
});
const hevy = (o = {}) => ({
	id: "i2", name: "Legs FT2", type: "WeightTraining", source: "HEVY", external_id: HEVY_ID,
	start_date_local: "2026-12-07T18:51:36", moving_time: 2646, icu_training_load: null, kg_lifted: 4876, strength: strength(), ...o,
});

type Call = { method: string; path: string; query: URLSearchParams; body: any };
let calls: Call[];
let activities: any[];
let events: any[];
let settings: any[];
let onPut: (a: any, body: any) => void;
let keepWrites: boolean;
let beforePut: (body: any) => Promise<void>;
let client: Client;

/** A separate MCP session: its own server instance, as http-server.ts creates. */
async function connect(): Promise<Client> {
	const server = new IntervalsMcpServer({ apiKey: "k", athleteId: "i0", baseUrl: "https://example.test" } as any);
	const [a, b] = InMemoryTransport.createLinkedPair();
	const c = new Client({ name: "t", version: "0" });
	await Promise.all([server.server.connect(a), c.connect(b)]);
	return c;
}

const writes = () => calls.filter((c) => c.method !== "GET");
async function call(name: string, args: Record<string, unknown> = {}) {
	const r: any = await client.callTool({ name, arguments: args });
	if (r.isError) throw new Error(r.content[0].text);
	return JSON.parse(r.content[0].text);
}

beforeEach(async () => {
	calls = [];
	activities = [manual(), hevy()];
	events = [];
	settings = [{ id: 5, types: ["Ride"], ftp: 200, lthr: 170, max_hr: 190, power_zones: [55, 75, 90, 105, 120, 150, 999], hr_zones: [1, 2, 3, 4, 5, 6, 7] }];
	onPut = (a, body) => Object.assign(a, body);
	keepWrites = true;
	beforePut = async () => {};
	vi.stubGlobal("fetch", async (url: string, init: any) => {
		const u = new URL(url);
		const c: Call = { method: init.method, path: u.pathname, query: u.searchParams, body: init.body ? JSON.parse(init.body) : undefined };
		calls.push(c);
		const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
		const missing = () => new Response("nope", { status: 404 });
		const last = c.path.split("/").pop()!;
		if (/\/activity\/i\d+$/.test(c.path)) {
			const a = activities.find((x) => x.id === last);
			if (!a) return missing();
			if (c.method === "DELETE") activities = activities.filter((x) => x !== a);
			if (c.method === "PUT") {
				await beforePut(c.body);
				onPut(a, c.body);
			}
			return ok(a);
		}
		if (c.path.endsWith("/activities")) return ok(activities);
		if (c.path.endsWith("/activities/manual")) return ok({ id: "i99", ...c.body });
		if (/\/events\/\d+$/.test(c.path)) {
			const e = events.find((x) => String(x.id) === last);
			if (!e) return missing();
			if (c.method === "DELETE") events = events.filter((x) => x !== e);
			if (c.method === "PUT") Object.assign(e, c.body);
			const { paired_activity_id, ...withoutPairing } = e; // single GET omits it
			return ok(withoutPairing);
		}
		if (c.path.endsWith("/events")) return ok(c.method === "POST" ? { id: 50, ...c.body } : events);
		if (c.path.endsWith("/wellness")) return ok([]);
		if (/\/sport-settings\/\d+$/.test(c.path)) {
			if (keepWrites) Object.assign(settings[0], c.body);
			return ok({ ...settings[0], ...c.body });
		}
		if (c.path.endsWith("/sport-settings")) return ok(settings);
		return ok({ icu_resting_hr: 50 });
	});
	client = await connect();
});
afterEach(() => vi.unstubAllGlobals());

describe("Rule 1 is retired", () => {
	it.each([
		["push_workout", { date: "2027-01-05", name: "Gym", type: "WeightTraining" }],
		["create_activity", { name: "Gym", type: "WeightTraining", start_date_local: "2027-01-05T10:00:00" }],
		["update_activity", { activity_id: "i1", name: "Gym" }],
	])("%s writes no load from rpe + duration, and warns", async (tool, args) => {
		const r = await call(tool, { ...args, rpe: 7, duration_minutes: 40 });
		expect(writes()).toHaveLength(1);
		expect(writes()[0].body).not.toHaveProperty("icu_training_load");
		expect(r.warning).toMatch(/icu_training_load/);
	});
	it("passes an explicit load through without a warning", async () => {
		const r = await call("create_activity", { name: "Gym", type: "WeightTraining", start_date_local: "2027-01-05T10:00:00", icu_training_load: 15, rpe: 7, duration_minutes: 40 });
		expect(writes()[0].body.icu_training_load).toBe(15);
		expect(r.warning).toBeUndefined();
	});
	it("does not send an empty PUT when only rpe/duration are given", async () => {
		await expect(call("update_activity", { activity_id: "i1", rpe: 7, duration_minutes: 40 })).rejects.toThrow(/No activity fields/);
		expect(writes()).toHaveLength(0);
	});
});

describe("duplicate detection", () => {
	it("pairs on time, and on a quoted Hevy id even when times differ", () => {
		expect(findDuplicatePairs([manual(), hevy()])[0]).toMatchObject({ matched_by: "time", keep: { id: "i1" }, merge: { id: "i2" } });
		const moved = manual({ start_date_local: "2026-12-07T12:00:00", description: `Hevy: ${HEVY_ID}` });
		expect(findDuplicatePairs([moved, hevy()])[0].matched_by).toBe("hevy_id");
	});
	it.each([
		["start 6 minutes apart", manual({ start_date_local: "2026-12-07T18:57:37" })],
		["durations differ by more than 20%", manual({ moving_time: 1900 })],
		["a ride", manual({ type: "Ride" })],
		["another import", manual({ source: "HEVY" })],
	])("does not pair: %s", (_n, other) => {
		expect(findDuplicatePairs([other, hevy()])).toEqual([]);
	});
	it("uses each activity once, giving id matches priority", () => {
		const other = manual({ id: "i3", description: `Hevy: ${HEVY_ID}` });
		const pairs = findDuplicatePairs([manual(), other, hevy()]);
		expect(pairs.map((p) => p.keep.id)).toEqual(["i3"]);
	});
	it("is reported by history and summary without altering totals", async () => {
		const h = await call("get_training_history");
		expect(h.possible_duplicates).toMatchObject([{ keep_id: "i1", merge_id: "i2" }]);
		expect(h.gymSessions.find((a: any) => a.id === "i2").strength.total_sets).toBe(3);
		const s = await call("get_training_summary");
		expect(s).toMatchObject({ gym_count: 2, duplicates: { count: 1, overcounted_hours: 0.74, overcounted_load: 0 } });
	});
	it("renders sets compactly", () => {
		expect(summarizeStrength(strength())!.exercises).toEqual([
			{ name: "Goblet Squat", sets: "warmup 10 @ 10 kg, 12 @ 16.5 kg RPE 7.5" },
			{ name: "Carry", per_side: true, sets: "40 m @ 19.5 kg" },
		]);
	});
});

describe("create_activity duplicate guard", () => {
	const args = { name: "Legs", type: "WeightTraining", start_date_local: "2026-12-07T18:53:00" };
	it("creates nothing when the session exists, unless overridden", async () => {
		expect((await call("create_activity", args)).created).toBe(false);
		expect(writes()).toHaveLength(0);
		await call("create_activity", { ...args, allow_duplicate: true });
		expect(writes()).toHaveLength(1);
	});
	it("ignores a ride at the same time", async () => {
		await call("create_activity", { ...args, type: "Ride" });
		expect(writes()).toHaveLength(1);
	});
});

it("update_activity round-trips unknown strength fields", async () => {
	await call("update_activity", { activity_id: "i1", strength: strength() });
	expect(writes()[0].body.strength).toEqual(strength());
});

describe("merge_duplicate_activities", () => {
	const pairs = [{ keep_id: "i1", merge_id: "i2" }];
	it("scan and preview change nothing; confirm needs pairs", async () => {
		expect((await call("merge_duplicate_activities")).count).toBe(1);
		expect((await call("merge_duplicate_activities", { pairs })).results[0].status).toBe("ready");
		await expect(call("merge_duplicate_activities", { confirm: true })).rejects.toThrow(/explicit pairs/);
		expect(writes()).toHaveLength(0);
	});
	it("copies sets, keeps the manual entry's own data, then deletes the import", async () => {
		const r = await call("merge_duplicate_activities", { pairs, confirm: true });
		expect(r).toMatchObject({ merged: 1, failed: 0 });
		expect(writes().map((c) => c.method)).toEqual(["PUT", "DELETE"]);
		expect(activities).toEqual([{ ...manual(), strength: strength() }]);
	});
	it("fills an empty weight from Hevy", async () => {
		activities[0].kg_lifted = null;
		await call("merge_duplicate_activities", { pairs, confirm: true });
		expect(activities[0].kg_lifted).toBe(4876);
	});
	it("never deletes when the sets did not stick", async () => {
		onPut = () => {};
		const r = await call("merge_duplicate_activities", { pairs, confirm: true });
		expect(r.results[0].error).toMatch(/NOT deleted/);
		expect(activities).toHaveLength(2);
	});
	it.each(["measure", "per_side", "superset", "rest", "note"])("never deletes when the read-back lost %s", async (field) => {
		const values: Record<string, unknown> = { measure: "weight_reps", per_side: true, superset: "1", rest: 90, note: "slow" };
		activities[1].strength.exercises[0][field] = values[field];
		onPut = (a, body) => {
			Object.assign(a, structuredClone(body));
			delete a.strength.exercises[0][field];
		};
		const r = await call("merge_duplicate_activities", { pairs, confirm: true });
		expect(r.results[0].error).toMatch(/NOT deleted/);
		expect(activities).toHaveLength(2);
	});
	it("never deletes when the write altered the load, and reports the old value", async () => {
		onPut = (a, body) => Object.assign(a, body, { icu_training_load: 0 });
		const r = await call("merge_duplicate_activities", { pairs, confirm: true });
		expect(r.results[0].error).toContain("icu_training_load (23 → 0)");
		expect(activities).toHaveLength(2);
	});
	it.each([
		["not an import", () => (activities[1].source = "MANUAL")],
		["import has heart rate", () => (activities[1].has_heartrate = true)],
		["different session", () => (activities[1].start_date_local = "2026-12-08T18:51:36")],
		["conflicting event links", () => (activities[1].paired_event_id = 8)],
		["keep has other sets", () => (activities[0].strength = { exercises: [{ name: "Other", sets: [{ reps: 1 }] }] })],
	])("refuses: %s", async (_n, arrange) => {
		arrange();
		expect((await call("merge_duplicate_activities", { pairs, confirm: true })).failed).toBe(1);
		expect(writes()).toHaveLength(0);
	});
	it("two sessions merging different imports into one activity cannot both delete", async () => {
		const other = strength("aaaaaaaa-0000-0000-0000-000000000002");
		other.exercises[0].sets[0].reps = 99;
		activities.push(hevy({ id: "i3", strength: other }));
		// Worst case: the second session has read the kept activity, but its write
		// lands only after the first has verified its copy and deleted its import.
		beforePut = async (body) => {
			if (body.strength.external_id !== other.external_id) return;
			await vi.waitFor(() => expect(activities.some((a) => a.id === "i2")).toBe(false));
		};
		const second = await connect();
		const run = (c: Client, merge_id: string) =>
			c.callTool({ name: "merge_duplicate_activities", arguments: { pairs: [{ keep_id: "i1", merge_id }], confirm: true } });
		await Promise.all([run(client, "i2"), run(second, "i3")]);
		expect(writes().filter((c) => c.method === "DELETE")).toHaveLength(1);
		expect(activities).toHaveLength(2);
	});
	it("resumes after an interrupted run, and stops a batch at the first failure", async () => {
		activities[0].strength = strength();
		const batch = [...pairs, { keep_id: "i8", merge_id: "i9" }, { keep_id: "i10", merge_id: "i11" }];
		const r = await call("merge_duplicate_activities", { pairs: batch, confirm: true });
		expect(r).toMatchObject({ merged: 1, failed: 1, not_attempted: 1 });
		expect(writes().map((c) => c.method)).toEqual(["DELETE"]);
	});
});

describe("delete tools", () => {
	it("delete_event previews, guards completed events via the list endpoint, and reports 404", async () => {
		events = [{ id: 7, category: "WORKOUT", start_date_local: "2026-12-07T00:00:00", paired_activity_id: "i1" }];
		expect(await call("delete_event", { event_id: 7 })).toMatchObject({ preview: true, requires_force: true });
		expect((await call("delete_event", { event_id: 7, confirm: true })).deleted).toBe(false);
		expect(writes()).toHaveLength(0);
		expect((await call("delete_event", { event_id: 7, confirm: true, force: true })).deleted).toBe(true);
		expect(await call("delete_event", { event_id: 7, confirm: true })).toMatchObject({ deleted: false, reason: "not found" });
	});
	it("delete_activity previews and guards paired activities", async () => {
		expect((await call("delete_activity", { activity_id: "i2" })).preview).toBe(true);
		expect((await call("delete_activity", { activity_id: "i1", confirm: true })).deleted).toBe(false);
		expect(writes()).toHaveLength(0);
		await call("delete_activity", { activity_id: "i2", confirm: true });
		expect(activities.map((a) => a.id)).toEqual(["i1"]);
	});
});

it("delete_activity treats a Strava stub as a risk", async () => {
	activities = [{ id: "i3", source: "STRAVA" }];
	expect(await call("delete_activity", { activity_id: "i3" })).toMatchObject({ preview: true, requires_force: true });
	expect((await call("delete_activity", { activity_id: "i3", confirm: true })).deleted).toBe(false);
	expect(writes()).toHaveLength(0);
});

describe("sport settings", () => {
	const hr_zones = [120, 148, 162, 172, 178, 181, 190];
	it("sends the full record with recalcHrZones=false on an HR-zone write", async () => {
		const r = await call("update_sport_settings", { sport: "Ride", hr_zones, confirm: true });
		const put = writes()[0];
		expect(put.query.get("recalcHrZones")).toBe("false");
		expect(put.body).toEqual({ ftp: 200, lthr: 170, max_hr: 190, power_zones: [55, 75, 90, 105, 120, 150, 999], hr_zones });
		expect(r.persisted).toBe(true);
	});
	it("reports a write that was echoed but not stored", async () => {
		keepWrites = false;
		expect(await call("update_sport_settings", { sport: "Ride", hr_zones, confirm: true })).toMatchObject({ persisted: false, not_persisted: ["hr_zones"] });
	});
	it("get_sport_settings returns records plus resting HR", async () => {
		expect(await call("get_sport_settings")).toMatchObject({ resting_hr: 50, sport_settings: [{ id: 5, ftp: 200 }] });
	});
});
