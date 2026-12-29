import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enable, disable, grantFor } from "../src/health/access.js";
import { healthTools, healthQuery } from "../src/modules/health.js";
import { archiveCatalog, archiveKeys } from "../src/health/pair-catalog.js";
import { measureIds } from "../src/health/measures.js";
import { syncArchive } from "../src/health/index.js";
import { distribution, pearson } from "../src/health/math.js";

type Row = Record<string, unknown>;
const day = "2024-11-03",
  next = "2024-11-04",
  start = Date.parse(day + "T00:00Z") / 1000;
const q = (key: string, value: number, unit: string, at = start): Row => ({
  type: "HKQuantityTypeIdentifier" + key,
  value,
  unit,
  startUnix: at,
  endUnix: at,
});
const heart = (v: number, at = start) => q("HeartRate", v, "count/min", at);
function fixture(t: TestContext, ids = ["all"]) {
  const base = mkdtempSync(join(tmpdir(), "explore-")),
    dir = join(base, "private"),
    root = join(base, "archive");
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const grant = enable(dir, { allowed: ids, root, mcp: true });
  const query = (name: string, args: Row = {}) =>
    healthQuery(dir, grant, "health_" + name, args) as any;
  const sync = () => syncArchive(dir, grant);
  function pack(d: string, rows: Row[], override: Record<string, Row> = {}) {
    const path = join(root, d.slice(0, 4), d.slice(5, 7));
    mkdirSync(path, { recursive: true });
    const file = d + ".samples.jsonl",
      detail = join(path, file);
    const types: Record<string, Row> = {};
    const text = rows
      .map((r, i) => {
        const k = archiveKeys.get(String(r.type))!;
        const h = (types[k] ??= { records: 0, ...override[k] });
        h.records = Number(h.records) + 1;
        return (
          JSON.stringify({
            id: d + "-" + i,
            sourceBundle: "fixture.private",
            archiveTimeZone: "UTC",
            ...r,
          }) + "\n"
        );
      })
      .join("");
    const header = {
      schema: "health-archive/daily-2",
      day: d,
      records: rows.length,
      summary: { day: d, types },
      detail: {
        file,
        bytes: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
      },
    };
    writeFileSync(detail, text);
    writeFileSync(join(path, d + ".json"), JSON.stringify(header));
    return detail;
  }
  const series = (metric: string, from = day, to = from, interval = "day") =>
    query("timeseries", { from, to, metric, interval });
  return { dir, root, grant, query, sync, pack, series };
}

test("all is explicit, covers the catalog, and does not expand prior grants", async (t) => {
  const f = fixture(t, ["steps"]);
  assert.equal(f.grant.analytics, undefined);
  assert.equal(healthTools(f.grant).length, 3);
  assert.throws(() => f.query("metrics"));
  const nextGrant = enable(f.dir, {
    allowed: ["all"],
    root: f.root,
    mcp: true,
  });
  assert.equal(archiveCatalog.length, 222);
  assert.equal(archiveKeys.size, 222);
  assert.equal(new Set(archiveKeys.values()).size, 222);
  assert.equal(new Set(nextGrant.analytics).size, 232);
  assert.equal(measureIds.length, 232);
  assert.equal(healthTools(nextGrant).length, 10);
  assert.throws(() => f.query("status"));
  assert.deepEqual(grantFor(f.dir), nextGrant);
  assert.throws(() =>
    enable(f.dir, { allowed: ["all", "sleep"], root: f.root, mcp: true }),
  );
});

test("a single metric never grants unrelated discovery, values or persistent access", async (t) => {
  const f = fixture(t, ["heart_rate"]);
  f.pack(day, [heart(72), q("BodyMass", 62, "kg")]);
  await f.sync();
  const result = f.query("metrics", {
    from: day,
    to: day,
    include_empty: true,
  });
  assert.deepEqual(
    result.metrics.map((m: any) => m.metric),
    ["heart_rate"],
  );
  assert.doesNotMatch(
    JSON.stringify(healthTools(f.grant).map((t) => t.schema.toJSONSchema())),
    /body_mass|steps/,
  );
  assert.throws(() => f.series("body_mass"));
  assert.throws(() =>
    f.query("correlation", { metric_x: "heart_rate", metric_y: "body_mass" }),
  );
  assert.throws(() =>
    f.query("statistics", { metric: "heart_rate", path: "secret" }),
  );
  disable(f.dir);
  assert.throws(() => f.series("heart_rate"));
});

test("nested series replace the parent, preserve percent units and separate repeated DST hours", async (t) => {
  const f = fixture(t);
  const t0 = start + 5 * 3600 + 120;
  f.pack(day, [
    {
      ...heart(99, t0),
      archiveTimeZone: "America/New_York",
      endUnix: t0 + 3600,
      seriesCount: 2,
      series_startUnix_endUnix_value: [
        [t0, t0, 50],
        [t0 + 3600, t0 + 3600, 70],
      ],
    },
    q("OxygenSaturation", 98, "%"),
  ]);
  await f.sync();
  const r = f.series("heart_rate");
  assert.equal(r.points[0].value, 60);
  assert.equal(r.points[0].samples, 2);
  assert.equal(r.points[0].distribution.median, 60);
  assert.equal(f.series("oxygen_saturation").points[0].value, 98);
  const hours = f.series("heart_rate", day, day, "hour").points;
  assert.deepEqual(hours.map((p: any) => p.hour).sort(), [
    "2024-11-03T01:00-04:00",
    "2024-11-03T01:00-05:00",
  ]);
  assert.equal(new Set(hours.map((p: any) => p.value)).size, 2);
});

test("cross-midnight child observations use their local day; replacing either side rechecks the result", async (t) => {
  const f = fixture(t);
  const midnight = start + 86400;
  const a = f.pack(day, [
    {
      ...heart(99, midnight - 5),
      endUnix: midnight + 5,
      seriesCount: 2,
      series_startUnix_endUnix_value: [
        [midnight - 5, midnight, 60],
        [midnight, midnight + 5, 80],
      ],
    },
  ]);
  f.pack(next, [heart(90, midnight)]);
  await f.sync();
  assert.equal(f.series("heart_rate", next).points[0].value, 85);
  assert.equal(
    f.series("heart_rate", next).points[0].distribution.median,
    null,
  );
  assert.equal(f.series("heart_rate", next, next, "hour").points[0].value, 85);
  assert.equal(f.series("heart_rate").points[0].value, 60);
  f.pack(next, []);
  await f.sync();
  assert.equal(f.series("heart_rate", next).points[0].value, 80);
  rmSync(a);
  await f.sync();
  assert.equal(f.series("heart_rate", next).points[0].value, null);
});
test("a damaged series or incompatible unit withholds just that measurement", async (t) => {
  const f = fixture(t);
  f.pack(day, [
    { ...heart(78), seriesCount: 2, gaps: ["quantitySeriesUnavailable"] },
    q("OxygenSaturation", 98, "count"),
    q("BodyMass", 63, "kg"),
  ]);
  await f.sync();
  assert.equal(f.series("heart_rate").points[0].value, null);
  assert.equal(f.series("oxygen_saturation").points[0].value, null);
  assert.equal(f.series("body_mass").points[0].value, 63);
});
test("no raw activity sum, stale sample, or hourly breakdown from a header-only day", async (t) => {
  const f = fixture(t);
  const file = f.pack(day, [heart(72), q("StepCount", 900, "count")], {
    StepCount: {
      dailyTotal: 0,
      method: "HKStatisticsCollectionQuery.cumulativeSum",
      unit: "count",
      timeZone: "UTC",
    },
  });
  const text = readFileSync(file);
  await f.sync();
  assert.equal(f.series("steps").points[0].value, 0);
  assert.throws(() => f.series("steps", day, day, "hour"));
  rmSync(file);
  await f.sync();
  assert.equal(f.series("steps").valid_summary_only_days, 1);
  assert.equal(f.series("heart_rate").points[0].value, null);
  assert.deepEqual(f.series("heart_rate", day, day, "hour").points, []);
  writeFileSync(file, "invalid");
  await f.sync();
  assert.equal(f.series("steps").points[0].value, null);
  writeFileSync(file, text);
  await f.sync();
  assert.equal(f.series("heart_rate").points[0].value, 72);
});
test("observed sums reject mixed providers, categories expose counts, protected fields never appear", async (t) => {
  const f = fixture(t);
  const meta = { startUnix: start, endUnix: start + 5 };
  f.pack(day, [
    q("DistanceCycling", 230, "m"),
    { ...q("DistanceCycling", 180, "m"), sourceBundle: "other.provider" },
    { type: "HKCategoryTypeIdentifierAppleStandHour", ...meta, category: 0 },
    { type: "HKCategoryTypeIdentifierAppleStandHour", ...meta, category: 1 },
    {
      type: "HKWorkoutRouteTypeIdentifier",
      ...meta,
      locationCount: 25,
      locations: [{ lat: 1, lon: 2 }],
    },
    {
      type: "HKCharacteristicTypeIdentifierDateOfBirth",
      ...meta,
      observedValue: "fixture-secret",
    },
  ]);
  await f.sync();
  assert.equal(f.series("distance_cycling").points[0].value, null);
  assert.deepEqual(f.series("apple_stand_hour").points[0].categories, {
    "0": 1,
    "1": 1,
  });
  assert.equal(f.series("route_point_count").points[0].value, 25);
  assert.equal(f.series("date_of_birth").points[0].value, 1);
  assert.doesNotMatch(
    JSON.stringify([
      f.series("date_of_birth"),
      f.series("workout_route"),
      f.query("metrics", { from: day, to: day }),
    ]),
    /fixture-secret|fixture.private|locations|sourceBundle|startUnix|\.jsonl/,
  );
});
test("equal-day weighting, Monday calendar windows, paired lag and comparisons", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 16; i++) {
    const at = start + i * 86400,
      d = new Date(at * 1000).toISOString().slice(0, 10);
    f.pack(d, [
      heart(60 + i, at),
      ...(i === 0 ? [heart(60, at)] : []),
      q("RestingHeartRate", 70 + 2 * i, "count/min", at),
    ]);
  }
  await f.sync();
  const to = "2024-11-18";
  const result = f.query("statistics", { metric: "heart_rate", from: day, to });
  assert.equal(result.daily_values.mean, 67.5);
  assert.equal(result.daily_values.median, 67.5);
  assert.equal(f.series("heart_rate", day, to, "week").points[0].total_days, 1);
  assert.equal(
    f.series("heart_rate", day, to, "month").points[0].valid_days,
    16,
  );
  const x = f.query("compare", {
    metric: "heart_rate",
    from: "2024-11-11",
    to,
  });
  assert.equal(x.absolute_change, 8);
  const lag = f.query("correlation", {
    metric_x: "heart_rate",
    metric_y: "resting_heart_rate",
    from: day,
    to,
    lag_days: 1,
  });
  assert.equal(lag.paired_days, 15);
  assert(Math.abs(lag.pearson_r - 1) < 1e-12);
  assert.throws(() =>
    f.query("compare", {
      metric: "heart_rate",
      from: day,
      to,
      baseline_from: day,
      baseline_to: to,
    }),
  );
  assert.throws(() => f.series("heart_rate", day, "2026-01-01", "hour"));
});
test("constant series, inadequate pairs, missing data, zero denominators", async (t) => {
  const f = fixture(t);
  f.pack(day, [heart(60), q("FlightsClimbed", 0, "count")]);
  f.pack(next, [
    heart(61, start + 86400),
    q("FlightsClimbed", 1, "count", start + 86400),
  ]);
  await f.sync();
  const diff = f.query("compare", {
    metric: "flights_climbed",
    from: next,
    to: next,
  });
  assert.equal(diff.change_percent, null);
  assert.equal(diff.reason, "zero_baseline");
  assert.equal(
    f.query("correlation", {
      metric_x: "heart_rate",
      metric_y: "flights_climbed",
      from: day,
      to: next,
    }).pearson_r,
    null,
  );
  assert.equal(
    pearson([
      [3, 2],
      [3, 1],
      [3, 4],
    ]),
    null,
  );
  assert.equal(distribution([]).mean, null);
  assert.equal(distribution([5, 0, 20]).median, 5);
});

test("every catalog type can be projected without exposing raw details and attachments", async (t) => {
  const f = fixture(t);
  const rows = archiveCatalog.map(([type, key, , , kind, unit]) => {
    const common = {
      type,
      startUnix: start,
      endUnix: start + 3600,
      observedValue: "redacted-private",
      name: "redacted-private",
      locations: [{ lat: 10, lon: 10 }],
      cdaBase64: "redacted-private",
    };
    if (kind === "Q") return { ...common, value: 1, unit };
    if (key === "SleepAnalysis")
      return {
        ...common,
        endUnix: start + 3 * 3600,
        stage: "asleepCore",
        category: 3,
      };
    if (kind === "C") return { ...common, category: 0 };
    return {
      ...common,
      score: 1,
      beatCount: 8,
      locationCount: 2,
      valence: 0,
      averageBPM: 60,
      activity: 37,
      durationSeconds: 1800,
      activeKcal: 12,
      exerciseMin: 5,
      standHours: 1,
      moveMin: 4,
      activeKcalGoal: 20,
      exerciseMinGoal: 10,
      standHoursGoal: 10,
    };
  });
  const total = (unit: string) => ({
    dailyTotal: 2,
    method: "HKStatisticsCollectionQuery.cumulativeSum",
    unit,
    timeZone: "UTC",
  });
  f.pack(day, rows, {
    StepCount: total("count"),
    DistanceWalkingRunning: total("m"),
    ActiveEnergyBurned: total("kcal"),
  });
  await f.sync();
  const result = f.query("metrics", { from: day, to: day });
  assert.equal(result.observed_types, 222);
  assert.deepEqual(
    result.metrics.filter((m: any) => m.valid_days !== 1),
    [],
  );
  assert.equal(result.metrics.length, 232);
  assert.equal(new Set(result.metrics.map((v: any) => v.metric)).size, 232);
  assert.doesNotMatch(
    JSON.stringify(result),
    /redacted-private|fixture.private|cdaBase64|locations/,
  );
});
test("observed cumulative quantities sum hourly contributions and never add series parents twice", async (t) => {
  const f = fixture(t);
  const key = "DistanceCycling";
  f.pack(day, [
    {
      ...q(key, 1000, "m"),
      seriesCount: 2,
      endUnix: start + 60,
      series_startUnix_endUnix_value: [
        [start, start + 30, 40],
        [start + 30, start + 60, 60],
      ],
    },
    q(key, 9, "m", start + 70),
  ]);
  await f.sync();
  const hourly = f.series("distance_cycling", day, day, "hour");
  assert.equal(hourly.basis, "observed_sum");
  assert.equal(hourly.points[0].samples, 3);
  assert.equal(hourly.points[0].value, 109);
  assert.equal(f.series("distance_cycling").points[0].value, 109);
});
test("grants and index updates cannot turn counts into clinical text or selected body statistics", async (t) => {
  const f = fixture(t, ["body_mass"]);
  const key = "body_mass";
  f.pack(day, [q("BodyMass", 60, "kg")]);
  await f.sync();
  assert.equal(f.series(key).points[0].value, 60);
  f.pack(day, [q("BodyMass", 62, "kg")]);
  await f.sync();
  assert.equal(f.series(key).points[0].value, 62);
  const g = enable(f.dir, { root: f.root, allowed: ["heart_rate"], mcp: true });
  await syncArchive(f.dir, g);
  assert.throws(() => f.series(key));
  assert.throws(() =>
    healthQuery(f.dir, g, "health_timeseries", {
      metric: key,
      from: day,
      to: day,
    }),
  );
});

test("comparisons reject mixed zones even when both periods have full coverage", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 8; i++) {
    const stamp = start + i * 86400 + 3600;
    const date = new Date(stamp * 1000).toISOString().slice(0, 10);
    const archiveTimeZone = i < 4 ? "UTC" : "Asia/Tokyo";
    f.pack(date, [
      { ...heart(60 + i, stamp), archiveTimeZone },
      { ...q("RestingHeartRate", 55 + i, "count/min", stamp), archiveTimeZone },
    ]);
  }
  await f.sync();
  const diff = f.query("compare", {
    metric: "heart_rate",
    from: "2024-11-07",
    to: "2024-11-10",
  });
  assert.equal(diff.period.valid_days, 4);
  assert.equal(diff.baseline.valid_days, 4);
  assert.equal(diff.reason, "mixed_time_zones");
  assert.equal(diff.absolute_change, null);
  assert.equal(diff.change_percent, null);
  const r = f.query("correlation", {
    metric_x: "heart_rate",
    metric_y: "resting_heart_rate",
    from: day,
    to: "2024-11-10",
  });
  assert.equal(r.paired_days, 8);
  assert.equal(r.reason, "mixed_time_zones");
  assert.equal(r.pearson_r, null);
});
