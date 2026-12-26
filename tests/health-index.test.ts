import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  renameSync,
  utimesSync,
  chmodSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { disable, enable, indexPath, grantFor } from "../src/health/access.js";
import { syncArchive, snapshot } from "../src/health/index.js";
import { createHealthServer } from "../src/health/server.js";
import { healthQuery } from "../src/modules/health.js";
import { metrics } from "../src/health/types.js";

const day = "2024-02-29";
const next = "2024-03-01";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "health-integration-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "private"),
    root = join(base, "archive");
  mkdirSync(root);
  function pack(date: string, id: string | null = "step-" + date, value = 88) {
    const at = Date.parse(date + "T00:00:00Z") / 1000;
    const common = {
      sourceBundle: "sensitive.provider",
      archiveTimeZone: "UTC",
      startUnix: at,
      endUnix: at + 100,
    };
    const lines = id
      ? [
          {
            ...common,
            id,
            type: "HKQuantityTypeIdentifierStepCount",
            value: 100,
          },
          {
            ...common,
            id: "sleep-" + date,
            type: "HKCategoryTypeIdentifierSleepAnalysis",
            endUnix: at + 8 * 3600,
            stage: "asleepCore",
          },
          {
            ...common,
            id: "workout-" + date,
            type: "HKWorkoutTypeIdentifier",
            startUnix: at + 10 * 3600,
            endUnix: at + 11 * 3600,
            activity: 37,
            durationSeconds: 3500,
            location: "private-marker",
          },
        ]
      : [];
    const text = lines.map((r) => JSON.stringify(r) + "\n").join("");
    const types = id
      ? {
          StepCount: {
            records: 1,
            unit: "count",
            method: "HKStatisticsCollectionQuery.cumulativeSum",
            dailyTotal: value,
            timeZone: "UTC",
          },
          SleepAnalysis: { records: 1 },
          Workout: { records: 1 },
        }
      : {};
    const folder = join(root, date.slice(0, 4), date.slice(5, 7));
    mkdirSync(folder, { recursive: true });
    const head = join(folder, date + ".json"),
      file = date + ".samples.jsonl",
      body = join(folder, file);
    const header = {
      schema: "health-archive/daily-2",
      day: date,
      records: lines.length,
      summary: { day: date, types },
      detail: {
        file,
        bytes: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
      },
    };
    const json = JSON.stringify(header);
    writeFileSync(head, json);
    writeFileSync(body, text);
    return { head, body, json, text };
  }
  const env = { PATH: process.env.PATH!, APPLE2AGENT_DATA_DIR: dir };
  const command = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, "health", ...args], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  return { base, dir, root, pack, env, command };
}

test("local health CLI works without Apple account, refuses unapproved MCP, erases only the index", async (t) => {
  const { dir, root, pack, command } = fixture(t);
  const files = pack(day);
  assert.deepEqual(command("status"), { enabled: false });
  assert.equal(
    command("enable", "--metrics", "steps", "--root", root).local_mcp,
    false,
  );
  const grant = grantFor(dir)!;
  assert.throws(() => createHealthServer(dir, grant), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(command("sync").imported, 1);
  const db = indexPath(dir, grant);
  assert(!readFileSync(db).includes("private-marker"));
  assert(!readFileSync(db).includes("sensitive.provider"));
  const result = command("daily", JSON.stringify({ day }));
  assert.equal(result.metrics.steps.value, 88);
  assert.deepEqual(Object.keys(result.metrics), ["steps"]);
  assert.throws(() =>
    healthQuery(dir, grant, "health_daily", { day, metrics: ["sleep"] }),
  );
  assert.throws(() => healthQuery(dir, grant, "health_sleep", {}));
  assert.throws(() =>
    healthQuery(dir, grant, "health_status", { from: "2021-01-01", to: day }),
  );
  assert.throws(() =>
    healthQuery(dir, grant, "health_daily", { day: "2024-02-30" }),
  );
  assert.throws(() =>
    healthQuery(dir, grant, "health_trends", {
      metric: "steps",
      period_days: 0,
    }),
  );
  assert.throws(() => healthQuery(dir, grant, "health_status", { root }));
  command("disable");
  assert(!existsSync(db));
  assert.deepEqual(readdirSync(join(dir, "health")).sort(), [
    "control.sqlite",
    "reserved.json",
  ]);
  assert(command("release-root", "--root", root).drive_block_removed);
  assert.deepEqual(readdirSync(join(dir, "health")), ["control.sqlite"]);
  assert.equal(readFileSync(files.body, "utf8"), files.text);
});

test("incremental scan quarantines incomplete, damaged and duplicate days and repairs changed summaries", async (t) => {
  const { dir, root, pack } = fixture(t);
  const f = pack(day, "move-id"),
    grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  const scan = () => syncArchive(dir, grant);
  const read = () => snapshot(dir, grant, day, next).days;
  assert.equal((await scan()).imported, 1);
  assert.equal((await scan()).reused, 1);
  writeFileSync(f.head, f.json.replace('"dailyTotal":88', '"dailyTotal":99'));
  assert.equal((await scan()).imported, 1);
  assert.equal(read()[0]!.data!.totals.steps!.value, 99);
  writeFileSync(f.body, f.text.replace('"value":100', '"value":101'));
  assert.equal((await scan()).days.invalid, 1);
  assert.deepEqual(read(), [{ day, state: "invalid" }]);
  renameSync(f.body, f.body + ".tmp");
  assert.equal((await scan()).days.invalid, 1);
  assert(!read()[0]!.data);
  writeFileSync(f.body, f.text);
  pack(next, "move-id");
  assert.equal((await scan()).days.conflict, 2);
  assert(read().every((d) => d.state === "conflict" && !d.data));
  pack(day, null);
  assert.equal((await scan()).days.verified, 2);
  assert.equal(read()[0]!.data!.totals.steps, undefined);
  assert.equal(read()[1]!.data!.totals.steps!.value, 88);
  renameSync(root, root + "-old");
  mkdirSync(root);
  assert.deepEqual(read(), []);
  await assert.rejects(scan(), { code: "HEALTH_SOURCE_UNAVAILABLE" });
});

test("grant change removes old projections, scoped access cannot silently expand", async (t) => {
  const { dir, root, base, pack } = fixture(t);
  pack(day);
  assert.throws(() =>
    enable(dir, { root, allowed: ["steps"], mcp: false }, [base]),
  );
  const grant = enable(dir, { root, allowed: [...metrics], mcp: true });
  const cached = indexPath(dir, grant);
  await syncArchive(dir, grant);
  const newGrant = enable(dir, { root, allowed: ["sleep"], mcp: true });
  assert(!existsSync(cached));
  assert.throws(() => snapshot(dir, grant, day, day));
  await syncArchive(dir, newGrant);
  const row = snapshot(dir, newGrant, day, day).days[0]!;
  assert.deepEqual(row.data!.totals, {});
  assert.deepEqual(row.data!.workouts, []);
  assert.equal(row.data!.sleep.length, 1);
  chmodSync(join(dir, "health", "grant.json"), 0o644);
  assert.throws(() => grantFor(dir));
  disable(dir);
  assert.equal(grantFor(dir), undefined);
});

test("actual stdio health client: background import, all five tools, no raw data, no inherited access after revoke", async (t) => {
  const { dir, root, pack, env } = fixture(t);
  pack(day);
  const grant = enable(dir, { root, allowed: [...metrics], mcp: true });
  const client = new Client({ name: "health-integration", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "health", "serve"],
    env,
    stderr: "pipe",
  });
  await client.connect(transport);
  try {
    const list = await client.listTools();
    assert.equal(list.tools.length, 5);
    assert(
      list.tools.every(
        (t) =>
          t.annotations?.readOnlyHint &&
          t.inputSchema.additionalProperties === false,
      ),
    );
    const query = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.doesNotMatch(
        JSON.stringify(result),
        /private-marker|sensitive\.provider|step-2024|sourceBundle|\.jsonl/,
      );
      return result.structuredContent as any;
    };
    const period = { from: day, to: day };
    for (let i = 0; i < 100; i++) {
      if ((await query("health_status", period)).index.state === "scanned")
        break;
      await wait(75);
    }
    assert.equal(
      (await query("health_status", period)).metrics.steps.valid_days,
      1,
    );
    assert.equal(
      (await query("health_daily", { day })).metrics.steps.value,
      88,
    );
    assert.equal(
      (await query("health_sleep", period)).days[0].main_sleep_minutes,
      480,
    );
    assert.equal(
      (await query("health_workouts", period)).duration_seconds,
      3500,
    );
    assert.equal(
      (await query("health_trends", { metric: "steps", end: day })).recent
        .average,
      88,
    );
    const forbidden = await client.callTool({
      name: "health_daily",
      arguments: { day, path: root },
    });
    assert.equal(forbidden.isError, true);
    assert(!JSON.stringify(forbidden).includes(root));
    disable(dir);
    assert.deepEqual((await client.listTools()).tools, []);
    assert.equal(
      (await client.callTool({ name: "health_daily", arguments: { day } }))
        .isError,
      true,
    );
    assert.notEqual(
      enable(dir, { root, allowed: ["steps"], mcp: true }).id,
      grant.id,
    );
    assert.deepEqual((await client.listTools()).tools, []);
  } finally {
    await client.close();
  }
});

test("recheck and interruption never present old verified values as a new scan", async (t) => {
  const { dir, root, pack } = fixture(t);
  const file = pack(day);
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  await syncArchive(dir, grant);
  renameSync(file.body, file.body + ".waiting");
  const stop = new AbortController();
  const checking = syncArchive(dir, grant, stop.signal);
  const mid = snapshot(dir, grant, day, day);
  assert.equal(mid.meta.state, "checking");
  assert.deepEqual(mid.days, []);
  await assert.rejects(syncArchive(dir, grant), { code: "HEALTH_BUSY" });
  stop.abort();
  await assert.rejects(checking);
  assert.equal(snapshot(dir, grant, day, day).meta.state, "failed");
  assert.deepEqual(snapshot(dir, grant, day, day).days, []);
  assert.equal((await syncArchive(dir, grant)).days.summary_only, 1);
  renameSync(file.body + ".waiting", file.body);
  assert.equal((await syncArchive(dir, grant)).days.verified, 1);
});

test("cloud-only placeholder names are counted and untouched until materialized", async (t) => {
  const { dir, root, pack } = fixture(t);
  const folder = join(root, "2024", "02");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "." + day + ".json.icloud"), "");
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  assert.equal((await syncArchive(dir, grant)).days.not_downloaded, 1);
  pack(day);
  assert.equal((await syncArchive(dir, grant)).days.verified, 1);
});

test("full profile does not inherit health; dedicated server filters metrics and tool names", async (t) => {
  const { dir, root, pack, env } = fixture(t);
  pack(day);
  enable(dir, { root, allowed: ["steps"], mcp: true });
  for (const args of [
    ["serve", "--profile", "all"],
    ["health", "serve"],
  ]) {
    const client = new Client({ name: "health-boundary", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, ...args],
        env,
        stderr: "pipe",
      }),
    );
    try {
      const { tools } = await client.listTools();
      const keys = tools
        .map((t) => t.name)
        .filter((n) => n.startsWith("health_"))
        .sort();
      assert.deepEqual(
        keys,
        args[0] === "serve"
          ? []
          : ["health_daily", "health_status", "health_trends"],
      );
      const daily = tools.find((t) => t.name === "health_daily");
      if (daily)
        assert.doesNotMatch(
          JSON.stringify(daily.inputSchema),
          /workouts|sleep|active_energy/,
        );
      for (const [name, input] of [
        ["health_sleep", {}],
        ["health_daily", { day, metrics: ["sleep"] }],
      ] as const) {
        const result = await client.callTool({ name, arguments: input });
        assert.equal(result.isError, true);
      }
    } finally {
      await client.close();
    }
  }
});

test("CLI auto-detects a simulated Build 7 container with no custom root, no account and no MCP", async (t) => {
  const { base, root, pack, env } = fixture(t);
  pack(day);
  const home = join(base, "synthetic-home");
  const parent = join(
    home,
    "Library",
    "Mobile Documents",
    "iCloud~com~andrelyl~HealthArchive",
  );
  mkdirSync(parent, { recursive: true });
  renameSync(root, join(parent, "Documents"));
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, "health", ...args], {
        env: { ...env, HOME: home },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  assert.equal(run("enable", "--metrics", "steps").local_mcp, false);
  assert.equal(run("sync").days.verified, 1);
  const status = run("status", JSON.stringify({ from: day, to: day }));
  assert.equal(status.metrics.steps.latest_day, day);
  assert.equal(status.index.first_verified_day, day);
  assert.equal(status.index.latest_verified_day, day);
  assert.equal(status.history_complete, null);
  assert.equal(run("disable").enabled, false);
});

test("embedded archives retain their verification level through mixed queries and paired migration", async (t) => {
  const { dir, root, pack } = fixture(t);
  const f = pack(day);
  pack(next);
  const original = JSON.parse(f.json);
  writeFileSync(
    f.head,
    JSON.stringify({
      schema: "health-archive/daily-1",
      samples: f.text
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x)),
      summary: original.summary,
    }),
  );
  renameSync(f.body, f.body + ".held");
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  const status = () =>
    healthQuery(dir, grant, "health_status", { from: day, to: next }) as any;
  assert.equal((await syncArchive(dir, grant)).days.verified, 2);
  assert.deepEqual(status().integrity, {
    paired_sha256: 1,
    embedded_counts: 1,
    summary_only: 0,
  });
  assert.equal(status().metrics.steps.valid_days, 2);
  assert.equal((await syncArchive(dir, grant)).reused, 2);
  renameSync(f.body + ".held", f.body);
  assert.equal((await syncArchive(dir, grant)).days.pending, 1);
  assert.equal(status().metrics.steps.valid_days, 1);
  writeFileSync(f.head, f.json);
  assert.equal((await syncArchive(dir, grant)).days.verified, 2);
  assert.deepEqual(status().integrity, {
    paired_sha256: 2,
    embedded_counts: 0,
    summary_only: 0,
  });
});

test("activity summaries can bridge missing sidecars but never prove sleep, workouts or complete history", async (t) => {
  const { dir, root, pack } = fixture(t);
  const first = pack(day);
  const later = pack(next, "late", 0);
  renameSync(later.body, later.body + ".held");
  const grant = enable(dir, { root, allowed: [...metrics], mcp: true });
  const query = (name: string, args: object) =>
    healthQuery(dir, grant, name, args) as any;
  const period = { from: day, to: next };
  const scan = () => syncArchive(dir, grant);
  assert.equal((await scan()).days.summary_only, 1);
  const status = query("health_status", period);
  assert.equal(status.history_complete, null);
  assert.equal(status.verified_days, 1);
  assert.equal(status.summary_only_days, 1);
  assert.equal(status.metrics.steps.valid_days, 2);
  assert.equal(status.metrics.steps.summary_only_days, 1);
  assert.equal(status.metrics.active_energy.summary_only_days, 0);
  assert.deepEqual(status.metrics.workouts.missing_days, [next]);
  const daily = query("health_daily", { day: next });
  assert.equal(daily.metrics.steps.value, 0);
  assert.equal(daily.metrics.steps.integrity, "summary_only");
  assert.equal(daily.metrics.workouts.count, null);
  assert.equal(daily.metrics.sleep.reason, "not_verified");
  const sleep = query("health_sleep", period);
  assert(sleep.days[0].flags.includes("following_day_unverified"));
  assert.equal(sleep.days[1].main_sleep_minutes, null);
  assert.equal(query("health_workouts", period).count, 1);
  const trend = query("health_trends", {
    end: next,
    metric: "steps",
    period_days: 1,
    baseline_days: 1,
  });
  assert.equal(trend.recent.summary_only_days, 1);
  assert.equal(trend.baseline.summary_only_days, 0);
  assert.equal(trend.change_percent, -100);
  assert.equal((await scan()).reused, 2);
  renameSync(later.body + ".held", later.body);
  assert.equal((await scan()).days.verified, 2);
  assert.equal(query("health_workouts", period).count, 2);
  writeFileSync(first.body, first.text + "x");
  assert.equal((await scan()).days.invalid, 1);
  renameSync(first.body, first.body + ".held");
  assert.equal((await scan()).days.invalid, 1);
  assert.equal(query("health_daily", { day }).metrics.steps.value, null);
  writeFileSync(first.body, first.text);
  assert.equal((await scan()).days.verified, 2);
});

test("a missing detail cannot clear an existing cross-day identity conflict", async (t) => {
  const { dir, root, pack } = fixture(t);
  const a = pack(day, "overlap");
  pack(next, "overlap");
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  const scan = () => syncArchive(dir, grant);
  assert.equal((await scan()).days.conflict, 2);
  renameSync(a.body, a.body + ".held");
  assert.equal((await scan()).days.conflict, 2);
  assert(snapshot(dir, grant, day, next).days.every((d) => !d.data));
  pack(next, "distinct");
  assert.equal((await scan()).days.summary_only, 1);
  assert.equal(
    snapshot(dir, grant, day, next).days[0]?.data?.totals.steps?.value,
    88,
  );
});

test("rejected pairs remain quarantined across header touches, replacement and eviction until fully verified", async (t) => {
  const { dir, root, pack } = fixture(t);
  const f = pack(day);
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  const scan = () => syncArchive(dir, grant);
  writeFileSync(f.body, f.text.replace('"value":100', '"value":101'));
  assert.equal((await scan()).days.invalid, 1);
  renameSync(f.body, f.body + ".held");
  utimesSync(f.head, 1234567890, 1234567890);
  assert.equal((await scan()).days.invalid, 1);
  renameSync(f.head, f.head + ".held");
  assert.equal((await scan()).days.pending, 1);
  writeFileSync(f.head, f.json);
  assert.equal((await scan()).days.invalid, 1);
  writeFileSync(f.head, f.json.replace('"dailyTotal":88', '"dailyTotal":99'));
  assert.equal((await scan()).days.invalid, 1);
  assert.deepEqual(snapshot(dir, grant, day, day).days, [
    { day, state: "invalid" },
  ]);
  writeFileSync(f.body, f.text);
  assert.equal((await scan()).days.verified, 1);
  assert.equal(
    snapshot(dir, grant, day, day).days[0]?.data?.totals.steps?.value,
    99,
  );
  renameSync(f.body, f.body + ".evicted");
  assert.equal((await scan()).days.summary_only, 1);
});

test("pre-upgrade indexes recheck unchanged data and preserve a rejected revision through a pending scan", async (t) => {
  const { dir, root, pack } = fixture(t);
  const f = pack(day);
  pack(next);
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  const scan = () => syncArchive(dir, grant);
  assert.equal((await scan()).days.verified, 2);
  renameSync(f.body, f.body + ".held");
  const db = new DatabaseSync(indexPath(dir, grant));
  try {
    db.exec("PRAGMA user_version=1");
    db.prepare(
      "UPDATE days SET revision='rejected:old-meta',state='pending',data=NULL WHERE day=?",
    ).run(day);
  } finally {
    db.close();
  }
  assert.deepEqual(snapshot(dir, grant, day, next).days, []);
  const migrated = await scan();
  assert.equal(migrated.reused, 0);
  assert.deepEqual(migrated.days, { invalid: 1, verified: 1 });
  assert.equal((await scan()).reused, 1);
  renameSync(f.body + ".held", f.body);
  assert.equal((await scan()).days.verified, 2);
});

test("older readers refuse a future index without changing its scan state", async (t) => {
  const { dir, root, pack } = fixture(t);
  pack(day);
  const grant = enable(dir, { root, allowed: ["steps"], mcp: false });
  await syncArchive(dir, grant);
  const db = new DatabaseSync(indexPath(dir, grant));
  try {
    db.exec("PRAGMA user_version=99");
    assert.deepEqual(snapshot(dir, grant, day, day).days, []);
    await assert.rejects(syncArchive(dir, grant), {
      code: "HEALTH_SOURCE_UNAVAILABLE",
    });
    assert.equal(db.prepare("SELECT phase FROM scan").get()?.phase, "scanned");
  } finally {
    db.close();
  }
});
