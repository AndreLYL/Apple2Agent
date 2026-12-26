import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveKeys } from "../src/health/pair-catalog.js";
import {
  fingerprint,
  fingerprints,
  PairError,
  readPair,
} from "../src/health/pair.js";
import { metrics } from "../src/health/types.js";

const day = "2026-12-25",
  zone = "Asia/Tokyo",
  midnight = 1798124400;
const step = {
  archiveTimeZone: zone,
  startUnix: midnight,
  endUnix: midnight,
  id: "s",
  type: "HKQuantityTypeIdentifierStepCount",
  unit: "count",
  value: 100,
};
const total = {
  dailyTotal: 88,
  timeZone: zone,
  unit: "count",
  method: "HKStatisticsCollectionQuery.cumulativeSum",
};
const sleep = {
  ...step,
  type: "HKCategoryTypeIdentifierSleepAnalysis",
  id: "private-id",
  sourceBundle: "private-bundle",
  stage: "asleepDeep",
  category: 4,
  startUnix: midnight - 600,
};
const workout = {
  ...step,
  type: "HKWorkoutTypeIdentifier",
  id: "private-id",
  sourceBundle: "private-bundle",
  activity: 37,
  durationSeconds: 900,
  endUnix: midnight + 1200,
};

type Fields = Record<string, unknown>;
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "health-pair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "2026", "12");
  await mkdir(dir, { recursive: true });
  const file = day + ".samples.jsonl",
    header = join(dir, day + ".json"),
    detail = join(dir, file);
  async function pack(rows: Fields[], metadata: Fields = total) {
    const types: Record<string, Fields> = {};
    for (const row of rows) {
      const key = archiveKeys.get(String(row.type))!;
      const entry = (types[key] ??= {
        records: 0,
        ...(key === "StepCount" ? metadata : {}),
      });
      entry.records = Number(entry.records) + 1;
    }
    const lines = rows.map((row) => JSON.stringify(row) + "\n").join("");
    const data = {
      schema: "health-archive/daily-2",
      day,
      records: rows.length,
      detail: {
        file,
        bytes: Buffer.byteLength(lines),
        sha256: createHash("sha256").update(lines).digest("hex"),
      },
      summary: { day, types },
    };
    await writeFile(detail, lines);
    await writeFile(header, JSON.stringify(data));
    return { data, lines };
  }
  return {
    root,
    dir,
    header,
    detail,
    pack,
    read: () => readPair(root, day, [...metrics]),
  };
}
const invalid = (e: unknown) => e instanceof PairError && e.state === "invalid";

test("Build 7 XCTest wire sample uses the HealthKit total instead of the raw 100", async (t) => {
  const f = await fixture(t);
  // Synthetic Swift-generated JSONL, including the trailing LF. The digest
  // is pinned independently of the TypeScript fixture writer.
  await writeFile(
    f.detail,
    '{"archiveTimeZone":"Asia/Tokyo","end":"2026-12-24T15:00:00.000Z","endUnix":1798124400,"id":"s","start":"2026-12-24T15:00:00.000Z","startUnix":1798124400,"type":"HKQuantityTypeIdentifierStepCount","value":100}\n',
  );
  await writeFile(
    f.header,
    JSON.stringify({
      schema: "health-archive/daily-2",
      day,
      records: 1,
      timeZones: [zone],
      detail: {
        file: day + ".samples.jsonl",
        bytes: 209,
        sha256:
          "cf5a2b2246347a3e2ce784f3f5091097846722a417aec79a45ba119598d79459",
      },
      summary: {
        day,
        types: {
          StepCount: {
            ...total,
            records: 1,
            gaps: [],
            name: "步数",
            sources: [],
            firstUnix: midnight,
            lastUnix: midnight,
          },
        },
      },
    }),
  );
  assert.deepEqual((await f.read()).data.totals, {
    steps: { value: 88, zone },
  });
});

test("Build 7 mixed files retain only granted projections and opaque scoped IDs", async (t) => {
  const f = await fixture(t);
  const route = {
    ...step,
    type: "HKWorkoutRouteTypeIdentifier",
    locations: ["秘密".repeat(800_000)],
  };
  const rings = {
    ...step,
    id: day,
    type: "HKActivitySummaryTypeIdentifier",
    endUnix: midnight + 86400,
  };
  await f.pack([route, step, sleep, workout, rings]);
  const limited = await readPair(f.root, day, ["steps"]);
  assert.deepEqual(limited.data, {
    totals: { steps: { value: 88, zone } },
    sleep: [],
    workouts: [],
    gaps: [],
  });
  assert.equal(limited.ids.length, 1);
  const all = await f.read();
  assert.equal(all.ids.length, 3);
  assert.equal(new Set(all.ids).size, 3);
  for (const id of all.ids) assert.match(id, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(all), /private|秘密/);
  assert.equal(all.data.sleep[0]?.stage, "asleepDeep");
  assert.equal(all.data.workouts[0]?.durationSeconds, 900);
  assert.equal(all.data.sleep[0]?.source, all.data.workouts[0]?.source);
});

test("activity totals are scoped to each allowed metric and require its own unit", async (t) => {
  const f = await fixture(t);
  const { data } = await f.pack([
    { ...step, type: "HKQuantityTypeIdentifierActiveEnergyBurned" },
    { ...step, type: "HKQuantityTypeIdentifierDistanceWalkingRunning" },
  ]);
  Object.assign(data.summary.types.ActiveEnergyBurned!, total, {
    dailyTotal: 123.4,
    unit: "kcal",
  });
  Object.assign(data.summary.types.DistanceWalkingRunning!, total, {
    dailyTotal: 8765.4,
    unit: "m",
  });
  await writeFile(f.header, JSON.stringify(data));
  assert.deepEqual((await f.read()).data.totals, {
    active_energy: { value: 123.4, zone },
    walk_run_distance: { value: 8765.4, zone },
  });
  assert.deepEqual(
    (await readPair(f.root, day, ["active_energy"])).data.totals,
    {
      active_energy: { value: 123.4, zone },
    },
  );
  data.summary.types.DistanceWalkingRunning!.unit = "km";
  await writeFile(f.header, JSON.stringify(data));
  const pair = await f.read();
  assert.deepEqual(pair.data.gaps, ["walk_run_distance"]);
  assert.deepEqual(pair.data.totals, { active_energy: { value: 123.4, zone } });
});

test("daily-2 verifies counts for all 222 types even with one grant", async (t) => {
  const f = await fixture(t);
  assert.equal(archiveKeys.size, 222);
  const { data } = await f.pack(
    Array.from(archiveKeys.keys(), (type) => ({ ...step, type })),
  );
  const result = await readPair(f.root, day, ["steps"]);
  assert.equal(result.data.totals.steps?.value, 88);
  assert.equal(result.ids.length, 1);
  data.summary.types.EnvironmentalAudioExposureEvent!.records = 2;
  await writeFile(f.header, JSON.stringify(data));
  await assert.rejects(readPair(f.root, day, ["steps"]), invalid);
});

test("true zero, missing totals, unsupported summaries, and empty replacements stay distinct", async (t) => {
  const f = await fixture(t);
  await f.pack([step], { ...total, dailyTotal: 0 });
  assert.equal((await f.read()).data.totals.steps?.value, 0);
  for (const changes of [
    { dailyTotal: undefined },
    { unit: "m" },
    { method: "rawSum" },
    { timeZone: "invalid-zone" },
    { gaps: ["mergedDailyTotalUnavailable"] },
  ]) {
    await f.pack([step], { ...total, ...changes });
    const { data } = await f.read();
    assert.deepEqual(data.totals, {});
    assert.deepEqual(data.gaps, ["steps"]);
  }
  await f.pack([
    { ...sleep, stage: "unknown" },
    { ...workout, durationSeconds: 1500 },
  ]);
  assert.deepEqual((await f.read()).data, {
    totals: {},
    sleep: [],
    workouts: [],
    gaps: ["sleep", "workouts"],
  });
  await f.pack([]);
  assert.deepEqual(await f.read(), {
    data: { totals: {}, sleep: [], workouts: [], gaps: [] },
    ids: [],
  });
});

test("corruption, wrong date, path traversal, repeated records and malformed input fail closed", async (t) => {
  const f = await fixture(t);
  const { data, lines } = await f.pack([step]);
  for (const change of [
    { schema: "health-archive/daily-1" },
    { day: "2026-12-26" },
    { records: 2 },
    { summary: { ...data.summary, day: "2026-12-26" } },
    { detail: { ...data.detail, file: "../private-path" } },
    { detail: { ...data.detail, bytes: data.detail.bytes - 1 } },
  ]) {
    await writeFile(f.header, JSON.stringify({ ...data, ...change }));
    await assert.rejects(f.read(), invalid);
  }
  await writeFile(f.header, JSON.stringify(data));
  await writeFile(f.detail, lines.replace("100", "101"));
  await assert.rejects(f.read(), invalid);
  await writeFile(f.header, "[private-value");
  await assert.rejects(
    f.read(),
    (e) => invalid(e) && !String(e).includes("private"),
  );
  for (const rows of [
    [step, step],
    [{ ...step, endUnix: midnight - 1 }],
    [{ ...step, startUnix: midnight - 1 }],
    [{ ...step, type: "unexpected" }],
  ]) {
    await f.pack(rows);
    await assert.rejects(f.read(), invalid);
  }
  await assert.rejects(readPair(f.root, "../private-path", []), invalid);
});

test("metadata tracks both files; missing files wait, symlinks are refused", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.read(), { state: "pending" });
  const { data } = await f.pack([step]);
  const revision = () => fingerprint(f.root, day);
  const v1 = await revision();
  data.summary.types.StepCount!.dailyTotal = 101;
  await writeFile(f.header, JSON.stringify(data));
  const v2 = await revision();
  assert.notEqual(v1, v2);
  await writeFile(f.detail, "");
  assert.notEqual(v2, await revision());
  await rename(f.detail, f.detail + ".actual");
  await symlink(f.detail + ".actual", f.detail);
  await assert.rejects(revision(), invalid);
  await assert.rejects(f.read(), invalid);
  await rename(f.dir, f.dir + ".actual");
  await symlink(f.dir + ".actual", f.dir);
  await assert.rejects(revision(), invalid);
});

test("daily-1 projects scoped records and defers to incoming daily-2 revisions", async (t) => {
  const f = await fixture(t);
  const samples = [step, sleep, workout];
  const { data } = await f.pack(samples);
  const modern = await f.read();
  const embedded = {
    schema: "health-archive/daily-1",
    samples,
    summary: data.summary,
  };
  await writeFile(f.header, JSON.stringify(embedded));
  const mixed = await fingerprint(f.root, day);
  await assert.rejects(f.read(), { state: "pending" });
  const missing = f.detail + ".offline";
  await rename(f.detail, missing);
  const legacy = await fingerprint(f.root, day);
  assert.notEqual(mixed, legacy);
  assert.deepEqual(await f.read(), {
    ...modern,
    data: { ...modern.data, integrity: "embedded_counts" },
  });
  const limited = await readPair(f.root, day, ["steps"]);
  assert.equal(limited.ids.length, 1);
  assert.deepEqual(limited.data.sleep, []);
  assert.deepEqual(limited.data.workouts, []);
  assert.equal(limited.data.totals.steps?.value, 88);
  await writeFile(f.header, JSON.stringify(data));
  assert.equal((await f.read()).data.integrity, "summary_only");
  assert.notEqual(legacy, await fingerprint(f.root, day));
  await rename(missing, f.detail);
  assert.deepEqual(await f.read(), modern);
});

test("daily-1 checks summary date, type counts, duplicate IDs, replacements and size", async (t) => {
  const f = await fixture(t);
  const schema = "health-archive/daily-1",
    types = { StepCount: { ...total, records: 1 } };
  const legacy = { schema, samples: [step], summary: { day, types } };
  for (const changes of [
    { summary: { day: "2026-12-24", types } },
    { summary: { day, types: {} } },
    { samples: [] },
    {
      samples: [step, step],
      summary: { day, types: { StepCount: { ...total, records: 2 } } },
    },
    { samples: [sleep] },
    { samples: {} },
    { detail: { file: "../../private" } },
  ]) {
    await writeFile(f.header, JSON.stringify({ ...legacy, ...changes }));
    await assert.rejects(f.read(), invalid);
  }
  await writeFile(
    f.header,
    JSON.stringify({ schema, samples: [], summary: { day, types: {} } }),
  );
  assert.deepEqual((await f.read()).ids, []);
  await writeFile(
    f.header,
    JSON.stringify({
      ...legacy,
      samples: [{ ...step, series: "a".repeat(3 << 20) }],
    }),
  );
  assert.equal((await f.read()).data.totals.steps?.value, 88);
  await writeFile(f.header, JSON.stringify(legacy) + " ".repeat(32 << 20));
  await assert.rejects(f.read(), invalid);
});

test("an evicted or symlinked sidecar never authorizes an embedded snapshot", async (t) => {
  const f = await fixture(t);
  const data = {
    schema: "health-archive/daily-1",
    samples: [],
    summary: { day, types: {} },
  };
  await writeFile(f.header, JSON.stringify(data));
  const stub = join(f.dir, "." + day + ".samples.jsonl.icloud");
  await writeFile(stub, "");
  await assert.rejects(f.read(), { state: "not_downloaded" });
  assert.match(await fingerprint(f.root, day), /\|offline:/);
  await rename(stub, stub + ".old");
  await symlink(stub + ".old", f.detail);
  await assert.rejects(f.read(), invalid);
  await assert.rejects(fingerprint(f.root, day), invalid);
});

test("daily-2 absent and evicted sidecars expose only scoped, labeled totals and upgrade on arrival", async (t) => {
  const f = await fixture(t);
  const { data } = await f.pack([
    step,
    sleep,
    workout,
    { ...step, type: "HKQuantityTypeIdentifierActiveEnergyBurned" },
    { ...step, type: "HKQuantityTypeIdentifierDistanceWalkingRunning" },
  ]);
  Object.assign(data.summary.types.ActiveEnergyBurned!, total, {
    dailyTotal: 345.2,
    unit: "kcal",
  });
  Object.assign(data.summary.types.DistanceWalkingRunning!, total, {
    dailyTotal: 2300,
    unit: "m",
  });
  const update = () =>
    writeFile(f.header, JSON.stringify({ ...data, timeZones: [zone] }));
  await update();
  const all = await f.read();
  assert.equal(all.ids.length, 5);
  await rename(f.detail, f.detail + ".held");
  const rev = await fingerprint(f.root, day);
  const partial = await f.read();
  assert.deepEqual(partial, {
    ids: [],
    data: {
      integrity: "summary_only",
      totals: {
        steps: { value: 88, zone },
        active_energy: { value: 345.2, zone },
        walk_run_distance: { value: 2300, zone },
      },
      gaps: ["sleep", "workouts"],
      sleep: [],
      workouts: [],
    },
  });
  assert.deepEqual((await readPair(f.root, day, ["steps"])).data, {
    integrity: "summary_only",
    totals: { steps: { value: 88, zone } },
    gaps: [],
    sleep: [],
    workouts: [],
  });
  assert.deepEqual((await readPair(f.root, day, ["sleep"])).data.totals, {});
  const stub = join(f.dir, "." + data.detail.file + ".icloud");
  await writeFile(stub, "not a real sample");
  assert.deepEqual(await f.read(), partial);
  const offline = await fingerprint(f.root, day);
  assert.notEqual(offline, rev);
  assert.deepEqual(await fingerprints(f.root, [day, "2026-12-26"]), [
    { day, revision: offline },
    { day: "2026-12-26", state: "pending" },
  ]);
  data.summary.types.StepCount!.dailyTotal = 0;
  await update();
  assert.notEqual(await fingerprint(f.root, day), offline);
  assert.equal((await f.read()).data.totals.steps!.value, 0);
  await rename(f.detail + ".held", f.detail);
  const updated = await f.read();
  assert.equal(updated.data.integrity, undefined);
  assert.deepEqual(updated.ids, all.ids);
  assert.equal(updated.data.totals.steps!.value, 0);
  assert.equal(updated.data.sleep.length, 1);
  // An old placeholder cannot override an actual, mismatched local file.
  await writeFile(f.detail, "damaged");
  await assert.rejects(f.read(), invalid);
});

test("a standalone header requires a coherent daily-2 manifest and never trusts invalid activity metadata", async (t) => {
  const f = await fixture(t);
  const { data } = await f.pack([step]);
  await rename(f.detail, f.detail + ".held");
  const set = (value: unknown) => writeFile(f.header, JSON.stringify(value));
  for (const change of [
    { schema: "health-archive/daily-1" },
    { day: "2026-12-26" },
    { records: 0 },
    { records: 2 },
    { records: 1.1 },
    { records: 250001 },
    { samples: [] },
    { timeZones: ["bogus"] },
    { summary: { ...data.summary, day: "2026-12-20" } },
    { summary: { day, types: { unknown: { records: 1 } } } },
    ...[
      { bytes: -1 },
      { bytes: 1.2 },
      { bytes: 0 },
      { bytes: "50" },
      { bytes: Number.MAX_SAFE_INTEGER },
      { sha256: "f".repeat(63) },
      { sha256: createHash("sha256").update("").digest("hex") },
      { file: "../other.jsonl" },
    ].map((d) => ({ detail: { ...data.detail, ...d } })),
  ]) {
    await set({ ...data, ...change });
    await assert.rejects(f.read(), invalid);
  }
  for (const change of [
    { method: "rawSum" },
    { unit: "m" },
    { dailyTotal: -1 },
    { dailyTotal: "99" },
    { timeZone: "missing" },
    { records: 0 },
    { records: 2 },
    { records: 0.5 },
    { gaps: ["mergedDailyTotalUnavailable"] },
    { firstUnix: midnight, lastUnix: midnight - 1 },
  ]) {
    await set({
      ...data,
      summary: {
        day,
        types: { StepCount: { ...total, records: 1, ...change } },
      },
    });
    await assert.rejects(f.read(), invalid);
  }
  await set({
    ...data,
    summary: {
      day,
      types: {
        StepCount: {
          unit: "count",
          records: 1,
          gaps: ["mergedDailyTotalUnavailable"],
        },
      },
    },
  });
  const p = await f.read();
  assert.deepEqual(p.data.gaps, ["steps"]);
  assert.deepEqual(p.data.totals, {});
  await symlink(
    f.detail + ".held",
    join(f.dir, "." + data.detail.file + ".icloud"),
  );
  await assert.rejects(f.read(), invalid);
  await assert.rejects(fingerprint(f.root, day), invalid);
});

test("summary-only handles a valid empty replacement without certifying a deletion", async (t) => {
  const f = await fixture(t);
  const { data } = await f.pack([]);
  await rename(f.detail, f.detail + ".held");
  assert.deepEqual(await f.read(), {
    ids: [],
    data: {
      integrity: "summary_only",
      totals: {},
      sleep: [],
      workouts: [],
      gaps: [],
    },
  });
  data.detail.sha256 = "f".repeat(64);
  await writeFile(f.header, JSON.stringify(data));
  await assert.rejects(f.read(), invalid);
});

test("summary bounds match the earliest start and latest end regardless of row order", async (t) => {
  const f = await fixture(t);
  const { data } = await f.pack([
    { ...step, id: "later", startUnix: midnight + 30, endUnix: midnight + 90 },
    step,
    sleep,
  ]);
  const bounds = data.summary.types.StepCount!;
  Object.assign(bounds, { firstUnix: midnight, lastUnix: midnight + 90 });
  Object.assign(data.summary.types.SleepAnalysis!, {
    firstUnix: sleep.startUnix,
    lastUnix: sleep.endUnix,
  });
  const save = () => writeFile(f.header, JSON.stringify(data));
  await save();
  assert.equal((await f.read()).data.totals.steps?.value, 88);
  bounds.lastUnix = midnight + 89;
  await save();
  await assert.rejects(f.read(), invalid);
  bounds.lastUnix = midnight + 90;
  bounds.firstUnix = midnight - 86400;
  await save();
  await assert.rejects(f.read(), invalid);
});

test("standalone date bounds respect ingestion zones, travel and overnight sleep", async (t) => {
  const f = await fixture(t);
  const { data } = await f.pack([step, sleep]);
  const item = data.summary.types.StepCount!;
  Object.assign(item, {
    firstUnix: midnight,
    lastUnix: midnight,
    timeZone: "UTC",
  });
  Object.assign(data.summary.types.SleepAnalysis!, {
    firstUnix: sleep.startUnix,
    lastUnix: sleep.endUnix,
  });
  await rm(f.detail);
  const save = (timeZones?: string[]) =>
    writeFile(f.header, JSON.stringify({ ...data, timeZones }));
  await save([zone]);
  assert.equal((await f.read()).data.integrity, "summary_only");
  item.firstUnix = midnight - 10 * 86400;
  await save([zone]);
  await assert.rejects(f.read(), invalid);
  await save();
  await assert.rejects(f.read(), invalid);
});
