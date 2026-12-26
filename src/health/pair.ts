import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { archiveKeys } from "./pair-catalog.js";
import type { Metric, Pair, State } from "./types.js";

type Failure = Exclude<State, "verified" | "conflict">;
export class PairError extends Error {
  constructor(readonly state: Failure) {
    super(state);
  }
}
function check(ok: unknown, state: Failure = "invalid"): asserts ok {
  if (!ok) throw new PairError(state);
}
// Do not forward filesystem paths or native JSON errors (which can quote a row).
function fail(e: unknown): never {
  if (e instanceof PairError) throw e;
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") throw new PairError("pending");
  if (
    code === "ELOOP" ||
    code === "ENOTDIR" ||
    e instanceof SyntaxError ||
    e instanceof RangeError ||
    e instanceof TypeError
  )
    throw new PairError("invalid");
  throw new PairError("unavailable");
}

function revision(st: BigIntStats) {
  check(st.isFile() && st.nlink === 1n);
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

async function inspect(root: string, day: string) {
  check(
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
      new Date(day).toISOString().startsWith(day),
  );
  const year = join(root, day.slice(0, 4)),
    month = join(year, day.slice(5, 7));
  for (const directory of [root, year, month])
    check((await lstat(directory)).isDirectory());
  const files = [
    join(month, day + ".json"),
    join(month, day + ".samples.jsonl"),
  ] as const;
  const [a, b] = await Promise.all(
    files.map((file) => lstat(file, { bigint: true })),
  );
  const head = revision(a!),
    detail = revision(b!);
  return { files, head, detail, fingerprint: head + "|" + detail };
}

// Both files count. Filling in a missing dailyTotal can change the header alone.
export async function fingerprint(root: string, day: string): Promise<string> {
  try {
    return (await inspect(resolve(root), day)).fingerprint;
  } catch (e) {
    fail(e);
  }
}

const stat = promisify(execFile);
async function ensureLocal(files: readonly string[]) {
  if (process.platform !== "darwin") return;
  // Node Stats omits st_flags. Inspect SF_DATALESS before opening either file.
  const { stdout } = await stat("/usr/bin/stat", ["-f", "%f", ...files], {
    timeout: 5000,
  });
  const flags = stdout.trim().split("\n");
  check(
    flags.length === files.length && flags.every((v) => /^\d+$/.test(v)),
    "unavailable",
  );
  check(!flags.some((v) => (Number(v) & 0x40000000) !== 0), "not_downloaded");
}

// Darwin's O_NOFOLLOW_ANY guards ancestor components as well as the leaf.
// It is mutually exclusive with O_NOFOLLOW and is not exported by Node.
const flags =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  (process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW);

const maxHeader = 2 << 20,
  maxLine = 32 << 20,
  maxRows = 250_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Fields;
}
function parse(buf: Buffer) {
  return object(JSON.parse(decoder.decode(buf)));
}
function numeric(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

async function header(file: FileHandle, expected: string) {
  const st = await file.stat({ bigint: true });
  check(revision(st) === expected, "changed");
  check(st.size > 0n && st.size <= maxHeader);
  const bytes = Buffer.alloc(Number(st.size));
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(
      bytes,
      offset,
      bytes.length - offset,
      offset,
    );
    check(bytesRead, "changed");
    offset += bytesRead;
  }
  return bytes;
}

// Hash exact bytes, then parse one UTF-8 line at a time. A long series or
// embedded route may exceed the size of a chunk, even within one sample.
async function visit(
  file: FileHandle,
  bytes: number,
  sha256: string,
  take: (row: Fields) => void,
) {
  const digest = createHash("sha256");
  let total = 0,
    pending = 0;
  const parts: Buffer[] = [];
  function consume(part: Buffer) {
    check(pending + part.length <= maxLine);
    take(parse(parts.length ? Buffer.concat([...parts, part]) : part));
    pending = 0;
    parts.length = 0;
  }
  for await (const chunk of file.createReadStream({
    autoClose: false,
    highWaterMark: 256 << 10,
  }) as AsyncIterable<Buffer>) {
    total += chunk.length;
    check(total <= bytes);
    digest.update(chunk);
    let offset = 0;
    for (
      let end = chunk.indexOf(10);
      end !== -1;
      end = chunk.indexOf(10, offset)
    ) {
      consume(chunk.subarray(offset, end));
      offset = end + 1;
    }
    if (offset < chunk.length) {
      pending += chunk.length - offset;
      check(pending <= maxLine);
      parts.push(chunk.subarray(offset));
    }
  }
  if (pending) consume(Buffer.alloc(0));
  check(total === bytes && digest.digest("hex") === sha256);
}

const selected = new Map<string, Metric>([
  ["StepCount", "steps"],
  ["ActiveEnergyBurned", "active_energy"],
  ["DistanceWalkingRunning", "walk_run_distance"],
  ["SleepAnalysis", "sleep"],
  ["Workout", "workouts"],
]);
const units = { steps: "count", active_energy: "kcal", walk_run_distance: "m" };
const stages = [
  "inBed",
  "asleepUnspecified",
  "awake",
  "asleepCore",
  "asleepDeep",
  "asleepREM",
];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function timeZone(
  value: unknown,
  zones: Map<string, Intl.DateTimeFormat>,
): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_+.:/-]{1,80}$/.test(value))
    return false;
  if (!zones.has(value)) {
    check(zones.size < 64);
    try {
      zones.set(
        value,
        new Intl.DateTimeFormat("en-CA", {
          timeZone: value,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }),
      );
    } catch {
      return false;
    }
  }
  return true;
}

async function project(
  day: string,
  allowed: Metric[],
  h: Fields,
  file: FileHandle,
  expected: string,
): Promise<Pair> {
  const summary = object(h.summary),
    detail = object(h.detail);
  check(
    h.schema === "health-archive/daily-2" &&
      h.day === day &&
      summary.day === day,
  );
  check(
    detail.file === day + ".samples.jsonl" &&
      typeof detail.sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(detail.sha256),
  );
  const st = await file.stat({ bigint: true });
  check(revision(st) === expected, "changed");
  check(detail.bytes === Number(st.size));
  check(
    numeric(h.records) &&
      Number.isSafeInteger(h.records) &&
      h.records >= 0 &&
      h.records <= maxRows,
  );
  const pair: Pair = {
    data: { totals: {}, sleep: [], workouts: [], gaps: [] },
    ids: [],
  };
  const zones = new Map<string, Intl.DateTimeFormat>();
  const gaps = new Set<Metric>(),
    seen = new Set<string>(),
    remaining = new Map<string, number>();
  for (const [key, entry] of Object.entries(object(summary.types))) {
    const item = object(entry),
      count = item.records;
    check(numeric(count) && Number.isSafeInteger(count) && count > 0);
    remaining.set(key, count);
    const metric = selected.get(key);
    if (!metric || !allowed.includes(metric)) continue;
    const missing = item.gaps ?? [];
    check(Array.isArray(missing));
    if (missing.length) gaps.add(metric);
    if (metric === "sleep" || metric === "workouts") continue;
    const value = item.dailyTotal,
      zone = item.timeZone;
    if (
      numeric(value) &&
      value >= 0 &&
      item.unit === units[metric] &&
      timeZone(zone, zones) &&
      item.method === "HKStatisticsCollectionQuery.cumulativeSum" &&
      !missing.includes("mergedDailyTotalUnavailable")
    )
      pair.data.totals[metric] = { value, zone };
    else gaps.add(metric);
  }
  await visit(file, detail.bytes, detail.sha256, (row) => {
    const {
      id,
      type,
      startUnix: start,
      endUnix: end,
      archiveTimeZone: zone,
    } = row;
    check(
      typeof type === "string" &&
        typeof id === "string" &&
        id.length > 0 &&
        id.length <= 256,
    );
    const key = archiveKeys.get(type);
    check(
      key &&
        numeric(start) &&
        numeric(end) &&
        start <= end &&
        start >= -8.64e12 &&
        end <= 8.64e12,
    );
    const left = remaining.get(key);
    check(left);
    if (left === 1) remaining.delete(key);
    else remaining.set(key, left - 1);
    const identity = key + "\0" + id;
    check(!seen.has(identity) && seen.size < maxRows);
    seen.add(identity);
    const hasZone = timeZone(zone, zones);
    if (hasZone)
      check(
        zones
          .get(zone)!
          .format((key === "SleepAnalysis" ? end : start) * 1000) === day,
      );
    const metric = selected.get(key);
    if (!metric || !allowed.includes(metric)) return;
    pair.ids.push(hash(identity));
    if (metric !== "sleep" && metric !== "workouts") return;
    if (
      !hasZone ||
      typeof row.sourceBundle !== "string" ||
      !row.sourceBundle ||
      end <= start
    ) {
      gaps.add(metric);
      return;
    }
    const interval = { start, end, zone, source: hash(row.sourceBundle) };
    const { stage, activity, durationSeconds } = row;
    if (metric === "sleep") {
      if (
        typeof stage === "string" &&
        stages.includes(stage) &&
        (row.category === undefined || row.category === stages.indexOf(stage))
      )
        pair.data.sleep.push({ ...interval, stage });
      else gaps.add(metric);
    } else if (
      numeric(activity) &&
      Number.isSafeInteger(activity) &&
      activity > 0 &&
      numeric(durationSeconds) &&
      durationSeconds >= 0 &&
      durationSeconds <= end - start + 1
    ) {
      pair.data.workouts.push({ ...interval, activity, durationSeconds });
    } else gaps.add(metric);
  });
  check(seen.size === h.records && remaining.size === 0);
  pair.data.gaps = [...gaps];
  return pair;
}

export async function readPair(
  root: string,
  day: string,
  allowed: Metric[],
): Promise<Pair> {
  try {
    const absolute = resolve(root);
    // Allow system aliases above the grant (e.g. macOS /var -> /private/var).
    const base = join(await realpath(dirname(absolute)), basename(absolute));
    const before = await inspect(base, day);
    await ensureLocal(before.files);
    const head = await open(before.files[0], flags);
    try {
      const raw = await header(head, before.head);
      const detail = await open(before.files[1], flags);
      try {
        const result = await project(
          day,
          allowed,
          parse(raw),
          detail,
          before.detail,
        );
        check(raw.equals(await header(head, before.head)), "changed");
        check(before.fingerprint === (await fingerprint(base, day)), "changed");
        return result;
      } finally {
        await detail.close();
      }
    } finally {
      await head.close();
    }
  } catch (e) {
    fail(e);
  }
}
