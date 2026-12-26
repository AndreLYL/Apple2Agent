import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../src/health/analytics.js";
import type {
  HealthQuery,
  IndexedDay,
  Metric,
  Projection,
  Sleep,
  Workout,
} from "../src/health/types.js";

const zone = "UTC",
  source = "opaque-source-not-for-model";
const prev = "2026-12-19",
  day = "2026-12-20",
  today = "2026-12-21";
const at = (stamp: string) => Date.parse(stamp) / 1000;
const midnight = at(day + "T00:00Z");

function verified(date: string, data: Partial<Projection> = {}): IndexedDay {
  return {
    day: date,
    state: "verified",
    data: { totals: {}, gaps: [], sleep: [], workouts: [], ...data },
  };
}
function run(
  query: HealthQuery,
  days: IndexedDay[],
  allowed: Metric[] = ["steps", "sleep", "workouts"],
) {
  const result = analyze({ today, timezone: zone, allowed, days, query });
  assert.equal(result.history_complete, null);
  assert.doesNotMatch(
    JSON.stringify(result),
    /opaque-source|startUnix|sourceBundle/,
  );
  return JSON.parse(JSON.stringify(result));
}

test("coverage separates verified file pairs, missing observations and stale snapshots", () => {
  const steps = { steps: { value: 0, zone } };
  const days: IndexedDay[] = [
    verified(prev, { totals: steps }),
    { ...verified(day, { totals: steps }), state: "conflict" },
    verified(today, { gaps: ["steps"] }),
  ];
  const status = run(
    { tool: "health_status", from: "2026-12-18", to: today },
    days,
    ["steps"],
  );
  assert.equal(status.verified_days, 2);
  assert.equal(status.states.not_indexed, 1);
  assert.deepEqual(status.integrity, {
    paired_sha256: 2,
    embedded_counts: 0,
    summary_only: 0,
  });
  assert.deepEqual(status.metrics, {
    steps: {
      valid_days: 1,
      summary_only_days: 0,
      latest_day: prev,
      missing_days: ["2026-12-18", day, today],
    },
  });
  const daily = (date: string) =>
    run({ tool: "health_daily", day: date, metrics: ["steps"] }, days);
  assert.equal(daily(prev).metrics.steps.value, 0);
  assert.equal(daily(day).metrics.steps.value, null);
  assert.equal(daily(today).metrics.steps.reason, "total_unavailable");
  assert.equal(daily(today).includes_today, true);
});

test("daily returns only selected fields, preserving units, total and detail gaps", () => {
  const days = [
    verified(day, {
      totals: {
        steps: { value: 88, zone },
        active_energy: { value: 91.5, zone },
        walk_run_distance: { value: 300, zone },
      },
      gaps: ["active_energy"],
    }),
  ];
  const metrics: Metric[] = ["active_energy", "walk_run_distance"];
  const daily = run({ tool: "health_daily", day, metrics }, days, metrics);
  assert.deepEqual(Object.keys(daily.metrics), metrics);
  assert.equal(daily.metrics.active_energy.value, 91.5);
  assert.equal(daily.metrics.active_energy.unit, "kcal");
  assert.equal(daily.metrics.active_energy.detail_gaps, true);
  assert.equal(daily.metrics.walk_run_distance.unit, "m");
  assert.throws(
    () => run({ tool: "health_daily", day, metrics }, days, ["steps"]),
    { code: "PERMISSION_DENIED" },
  );
  assert.throws(
    () => run({ tool: "health_sleep", from: day, to: day }, days, ["steps"]),
    { code: "PERMISSION_DENIED" },
  );
});

const trend = {
  tool: "health_trends",
  metric: "steps",
  period_days: 7,
  baseline_days: 28,
  end: day,
} as const;
function activity(date: string, value: number, timeZone = zone) {
  return verified(date, { totals: { steps: { value, zone: timeZone } } });
}

test("compares 7 completed days against the previous 28 using observed days only", () => {
  const sample = [7200, 8500, null, 6700, 9200, 10300, 8800];
  const days: IndexedDay[] = [];
  for (let i = 0; i < 35; i++) {
    const value = i < 28 ? ([3, 17].includes(i) ? null : 7100) : sample[i - 28];
    const date = new Date((midnight - 86400 * (34 - i)) * 1000)
      .toISOString()
      .slice(0, 10);
    if (value !== null && value !== undefined) days.push(activity(date, value));
  }
  const report = run(trend, days);
  assert.equal(report.recent.average, 8450);
  assert.equal(report.recent.valid_days, 6);
  assert.equal(report.baseline.average, 7100);
  assert.equal(report.baseline.valid_days, 26);
  assert.deepEqual(report.recent.missing_days, ["2026-12-16"]);
  assert.equal(report.change_percent, 19);
  assert.equal(report.absolute_change, 1350);
  assert.equal(report.baseline.to, "2026-12-13");
  assert.throws(() => run({ ...trend, end: today }, days), {
    code: "INVALID_INPUT",
  });
});

test("no invented relative differences for zero, sparse or mixed timezone samples", () => {
  const short = { ...trend, period_days: 1, baseline_days: 1 };
  const zero = run(short, [activity(prev, 0), activity(day, 50)]);
  assert.equal(zero.change_percent, null);
  assert.equal(zero.absolute_change, 50);
  assert.equal(zero.reason, "zero_baseline");
  const sparse = run(trend, [activity(day, 50)]);
  assert.equal(sparse.baseline.average, null);
  assert.equal(sparse.absolute_change, null);
  assert.equal(sparse.reason, "insufficient_coverage");
  const mixed = run(short, [
    activity(prev, 100),
    activity(day, 150, "Asia/Tokyo"),
  ]);
  assert.equal(mixed.reason, "mixed_time_zones");
  assert.equal(mixed.change_percent, null);
});

function segment(from: number, to: number, stage = "asleepCore"): Sleep {
  return {
    start: midnight + from * 60,
    end: midnight + to * 60,
    stage,
    source,
    zone,
  };
}
const sleepQuery = { tool: "health_sleep", from: day, to: day } as const;
test("sleep groups by wake day, unions overlapping stages, and keeps naps separate", () => {
  const days = [
    verified(prev, { sleep: [segment(-70, -5)] }),
    verified(day, {
      sleep: [
        segment(-90, 410, "inBed"),
        segment(-10, 70, "asleepDeep"),
        segment(70, 85, "awake"),
        segment(85, 385, "asleepUnspecified"),
        segment(780, 805),
        segment(1360, 1435),
      ],
    }),
    verified(today, { sleep: [segment(1435, 1770)] }),
  ];
  const report = run(sleepQuery, days);
  assert.equal(report.days.length, 1);
  const main = report.days[0];
  assert.equal(main.main_sleep_minutes, 440);
  assert.equal(main.in_bed_minutes, 500);
  assert.equal(main.awake_minutes, 15);
  assert.equal(main.other_sleep_minutes, 25);
  assert.equal(main.stage_minutes, null);
  assert.deepEqual(main.flags, ["stage_overlap"]);
  assert.equal(report.average_main_sleep_minutes, 440);
  const daily = run({ tool: "health_daily", day, metrics: ["sleep"] }, days);
  assert.equal(daily.metrics.sleep.main_sleep_minutes, 440);
  const next = run({ tool: "health_sleep", from: today, to: today }, days);
  assert.equal(next.days[0].main_sleep_minutes, 410);
  const pending = run(sleepQuery, days.slice(0, 2)).days[0];
  assert.ok(pending.flags.includes("possible_continuation"));
  assert.equal(pending.other_sleep_minutes, 25);
});

test("sleep keeps ambiguous, short, in-bed only and missing evidence distinct", () => {
  function inspect(...sleep: Sleep[]) {
    return run(sleepQuery, [verified(day, { sleep })]).days[0];
  }
  const conflict = inspect(segment(60, 300), {
    ...segment(90, 290),
    source: "second-device",
  });
  assert.equal(conflict.main_sleep_minutes, null);
  assert.equal(conflict.reason, "source_or_zone_conflict");
  assert.equal(
    inspect(segment(60, 300), segment(90, 140, "awake")).reason,
    "awake_asleep_conflict",
  );
  const short = inspect(segment(720, 745));
  assert.equal(short.main_sleep_minutes, null);
  assert.equal(short.other_sleep_minutes, 25);
  const bed = inspect(segment(0, 300, "inBed"));
  assert.equal(bed.in_bed_minutes, 300);
  assert.equal(bed.main_sleep_minutes, null);
  assert.equal(run(sleepQuery, []).average_main_sleep_minutes, null);
  const partial = run(sleepQuery, [
    verified(day, { sleep: [segment(0, 300)], gaps: ["sleep"] }),
  ]);
  assert.equal(partial.days[0].reason, "detail_gaps");
  assert.equal(partial.valid_days, 0);
  const staged = inspect(segment(30, 150), segment(165, 200, "asleepREM"));
  assert.equal(staged.unclassified_minutes, 15);
  assert.equal(staged.awake_minutes, null);
  assert.equal(staged.stage_minutes.asleepCore, 120);
  assert.equal(staged.stage_minutes.asleepREM, 35);
});

test("sleep uses elapsed time over the spring DST gap", () => {
  const wake = "2026-03-08";
  const sleep = [
    {
      stage: "asleepCore",
      source,
      zone: "America/New_York",
      start: at("2026-03-07T23:00:00-05:00"),
      end: at("2026-03-08T07:00:00-04:00"),
    },
  ];
  const report = run({ tool: "health_sleep", from: wake, to: wake }, [
    verified(wake, { sleep }),
  ]);
  assert.equal(report.days[0].main_sleep_minutes, 420);
  assert.equal(report.days[0].time_zone, "America/New_York");
});

function workout(from: number, to: number, activity = 37): Workout {
  return {
    ...segment(from, to),
    activity,
    durationSeconds: (to - from - 2) * 60,
  };
}
test("workouts use active duration grouped by activity, withholding overlapping days", () => {
  const q = { tool: "health_workouts", from: day, to: today } as const;
  const days = [
    verified(day, {
      workouts: [workout(60, 90), workout(90, 120), workout(500, 510, 9999)],
    }),
  ];
  const report = run(q, days);
  assert.equal(report.valid_days, 1);
  assert.equal(report.days[1].count, null);
  assert.equal(report.count, 3);
  assert.equal(report.duration_seconds, 64 * 60);
  assert.deepEqual(report.by_activity[0], {
    activity: 37,
    name: "running",
    count: 2,
    duration_seconds: 56 * 60,
  });
  assert.equal(report.by_activity[1].name, null);
  const overlapping = [
    verified(prev, { workouts: [workout(-15, 80)] }),
    ...days,
  ];
  const conflict = run(q, overlapping);
  assert.equal(conflict.days[0].reason, "workout_overlap");
  assert.equal(conflict.count, null);
});

const alternate = (
  from: number,
  to: number,
  stage = "asleepUnspecified",
): Sleep => ({
  ...segment(from, to, stage),
  source: "opaque-source-secondary",
});
function night(...sleep: Sleep[]) {
  return run(sleepQuery, [
    verified(prev),
    verified(day, { sleep }),
    verified(today),
  ]).days[0];
}

test("a staged source wins over a corroborating coarse night without borrowing its nap, awake or in-bed records", () => {
  const evidence = [
    segment(0, 125),
    segment(125, 145, "awake"),
    segment(145, 300, "asleepDeep"),
    segment(300, 420, "asleepREM"),
    alternate(-10, 430),
    alternate(-20, 435, "inBed"),
    alternate(60, 75, "awake"),
    alternate(710, 730),
  ];
  const summary = night(...evidence);
  assert.deepEqual(summary, night(...evidence.reverse()));
  assert.equal(summary.source_count, 2);
  assert.equal(summary.source_selection, "staged_consensus");
  assert.ok(summary.flags.includes("source_timing_disagreement"));
  assert.equal(summary.main_sleep_minutes, 400);
  assert.equal(summary.awake_minutes, 20);
  assert.equal(summary.in_bed_minutes, null);
  assert.equal(summary.other_sleep_minutes, null);
  assert.equal(summary.stage_minutes.asleepREM, 120);
});

test("one coherent source remains usable beside short or bed-only evidence, never mixed", () => {
  const summary = night(
    segment(60, 300),
    alternate(90, 140, "asleepCore"),
    alternate(30, 330, "inBed"),
  );
  assert.equal(summary.source_selection, "only_main_source");
  assert.equal(summary.main_sleep_minutes, 240);
  assert.equal(summary.in_bed_minutes, null);
  assert.equal(summary.other_sleep_minutes, null);
  const noSleep = night(
    segment(60, 180, "inBed"),
    alternate(130, 270, "inBed"),
  );
  assert.equal(noSleep.main_sleep_minutes, null);
  assert.equal(noSleep.in_bed_minutes, null);
});

test("identical provider copies count once; conflicting ancillary evidence is withheld irrespective of order", () => {
  const copies = [
    segment(0, 200),
    segment(200, 350, "asleepREM"),
    alternate(0, 200, "asleepCore"),
    alternate(200, 350, "asleepREM"),
  ];
  const mirrored = night(...copies);
  assert.equal(mirrored.source_selection, "corroborated");
  assert.equal(mirrored.main_sleep_minutes, 350);
  assert.equal(mirrored.stage_minutes.asleepCore, 200);
  const extra = [...copies, alternate(-30, 365, "inBed"), segment(680, 715)];
  const reduced = night(...extra);
  assert.deepEqual(reduced, night(...extra.reverse()));
  assert.equal(reduced.main_sleep_minutes, 350);
  assert.equal(reduced.other_sleep_minutes, null);
  assert.equal(reduced.in_bed_minutes, null);
  assert.ok(reduced.flags.includes("auxiliary_disagreement"));
  const discordant = night(segment(60, 300), alternate(60, 300, "asleepDeep"));
  assert.equal(discordant.main_sleep_minutes, 240);
  assert.equal(discordant.stage_minutes, null);
});

test("mismatched or equally strong source timelines do not produce a guessed duration", () => {
  for (const rows of [
    [segment(0, 320), alternate(260, 700)],
    [segment(0, 320), alternate(20, 340, "asleepDeep")],
    [segment(0, 320, "asleepUnspecified"), alternate(10, 330)],
    [segment(0, 90), segment(180, 320), alternate(0, 320)],
    [segment(0, 320), { ...alternate(0, 320), zone: "Europe/Berlin" }],
  ]) {
    const result = night(...rows);
    assert.equal(result.source_selection, "unresolved");
    assert.equal(result.reason, "source_or_zone_conflict");
    assert.equal(result.main_sleep_minutes, null);
    assert.deepEqual(result, night(...rows.reverse()));
  }
});

test("same-source explicit awake and precise stages override only overlapping coarse minutes", () => {
  const rows = [
    segment(0, 415, "asleepUnspecified"),
    segment(10, 170, "asleepDeep"),
    segment(170, 195, "awake"),
    segment(175, 185, "awake"),
    segment(195, 385, "asleepREM"),
  ];
  const main = night(...rows, ...rows);
  assert.equal(main.main_sleep_minutes, 390);
  assert.equal(main.awake_minutes, 25);
  assert.deepEqual(main.stage_minutes, {
    asleepCore: null,
    asleepDeep: 160,
    asleepREM: 190,
    asleepUnspecified: 40,
  });
  assert.equal(main.unclassified_minutes, 0);
  assert.ok(main.flags.includes("coarse_stage_overlap"));
  assert.ok(main.flags.includes("awake_overrides_unspecified"));
  const trimmed = night(
    segment(0, 350, "asleepUnspecified"),
    segment(0, 45, "awake"),
  );
  assert.equal(trimmed.main_sleep_minutes, 305);
  assert.ok(trimmed.flags.includes("awake_overrides_unspecified"));
  assert.equal(
    night(...rows, segment(202, 207, "awake")).reason,
    "awake_asleep_conflict",
  );
  assert.equal(
    night(segment(0, 180, "awake"), segment(0, 180, "asleepUnspecified"))
      .reason,
    "awake_asleep_conflict",
  );
});

test("unverified adjacent dates and summary-only neighbors mark uncertain night boundaries", () => {
  for (const before of [
    undefined,
    {
      ...verified(prev, { integrity: "summary_only" }),
      state: "summary_only" as const,
    },
  ]) {
    const days = [
      ...(before ? [before] : []),
      verified(day, { sleep: [segment(30, 390), segment(1380, 1435)] }),
    ];
    const result = run(sleepQuery, days).days[0];
    assert.equal(result.main_sleep_minutes, 360);
    assert.equal(result.other_sleep_minutes, null);
    assert.ok(result.flags.includes("previous_day_unverified"));
    assert.ok(result.flags.includes("possible_earlier_sleep"));
    assert.ok(result.flags.includes("possible_continuation"));
  }
});

test("time buckets around midnight never splice records from different providers", () => {
  const days = [
    verified(prev, { sleep: [alternate(-100, -10)] }),
    verified(day, { sleep: [segment(0, 250), alternate(0, 10, "awake")] }),
    verified(today),
  ];
  const result = run(sleepQuery, days).days[0];
  assert.equal(result.main_sleep_minutes, 250);
  assert.equal(result.awake_minutes, null);
  assert.equal(result.source_selection, "only_main_source");
});
