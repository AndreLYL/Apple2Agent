import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { collect } from "./collect.js";
import { archiveKeys } from "./pair-catalog.js";
import type { Metric, Pair, State } from "./types.js";

type Failure = Exclude<State, "verified" | "summary_only" | "conflict">;
export class PairError extends Error {
  constructor(readonly state: Failure) {
    super(state);
  }
}
function check(ok: unknown, state: Failure = "invalid"): asserts ok {
  if (!ok) throw new PairError(state);
}
// Do not forward filesystem paths or native JSON errors (which can quote a row).
function problem(e: unknown): PairError {
  if (e instanceof PairError) return e;
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return new PairError("pending");
  if (
    code === "ELOOP" ||
    code === "ENOTDIR" ||
    e instanceof SyntaxError ||
    e instanceof RangeError ||
    e instanceof TypeError
  )
    return new PairError("invalid");
  return new PairError("unavailable");
}

function revision(st: BigIntStats) {
  check(st.isFile() && st.nlink === 1n);
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

// Older iCloud clients represent an evicted file with a hidden stub.
// A missing sidecar can identify a daily-1 document, a stub never does.
async function fileRevision(file: string) {
  const stat = async (path: string) => {
    try {
      return revision(await lstat(path, { bigint: true }));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
      return undefined;
    }
  };
  const current = await stat(file);
  if (current) return { current, stub: undefined };
  const stub = join(dirname(file), "." + basename(file) + ".icloud");
  return { current, stub: await stat(stub) };
}

async function metadata(root: string, day: string) {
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
  const [head, detail] = await Promise.all([
    fileRevision(files[0]),
    fileRevision(files[1]),
  ]);
  check(!head.stub, "not_downloaded");
  check(head.current, "pending");
  return { files, head: head.current, body: detail.current, stub: detail.stub };
}

const stat = promisify(execFile);
async function offlineFiles(files: string[]) {
  const offline = new Set<string>();
  if (process.platform !== "darwin" || !files.length) return offline;
  // Node Stats omits st_flags. Ask once per metadata batch, without opening
  // any data or assuming that a change in SF_DATALESS changes mtime.
  const { stdout } = await stat("/usr/bin/stat", ["-f", "%f", ...files], {
    timeout: 5000,
  });
  const flags = stdout.trim().split("\n");
  check(
    flags.length === files.length && flags.every((v) => /^\d+$/.test(v)),
    "unavailable",
  );
  flags.forEach((v, i) => {
    if ((Number(v) & 0x40000000) !== 0) offline.add(files[i]!);
  });
  return offline;
}

type Meta = Awaited<ReturnType<typeof metadata>>;
function local(meta: Meta, offline: Set<string>) {
  const { files, head, body, stub } = meta;
  if (offline.has(files[0])) return new PairError("not_downloaded");
  const evicted = !!stub || offline.has(files[1]);
  const side = evicted ? "offline:" + (stub ?? body) : (body ?? "absent");
  return {
    files,
    head,
    detail: evicted ? undefined : body,
    evicted,
    fingerprint: head + "|" + side,
  };
}

async function inspect(root: string, day: string) {
  const meta = await metadata(root, day);
  const result = local(
    meta,
    await offlineFiles(meta.body ? [...meta.files] : [meta.files[0]]),
  );
  if (result instanceof PairError) throw result;
  return result;
}

// Both files count. Filling in a missing dailyTotal can change the header alone.
export async function fingerprint(root: string, day: string): Promise<string> {
  try {
    return (await inspect(resolve(root), day)).fingerprint;
  } catch (e) {
    throw problem(e);
  }
}

export async function fingerprints(root: string, days: string[]) {
  const items = await Promise.all(
    days.map((day) => metadata(resolve(root), day).catch(problem)),
  );
  const files = items.flatMap((item) =>
    item instanceof PairError
      ? []
      : item.body
        ? [...item.files]
        : [item.files[0]],
  );
  try {
    const offline = await offlineFiles(files);
    return items.map((item, i) => {
      const result = item instanceof PairError ? item : local(item, offline);
      return result instanceof PairError
        ? { day: days[i]!, state: result.state }
        : { day: days[i]!, revision: result.fingerprint };
    });
  } catch {
    // One disappearing file must not turn an entire batch into a gap.
    return Promise.all(
      days.map(async (day) => {
        try {
          return { day, revision: await fingerprint(root, day) };
        } catch (e) {
          return { day, state: problem(e).state };
        }
      }),
    );
  }
}

// Darwin's O_NOFOLLOW_ANY guards ancestor components as well as the leaf.
// It is mutually exclusive with O_NOFOLLOW and is not exported by Node.
const flags =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  (process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW);

const maxHeader = 2 << 20,
  maxEmbedded = 32 << 20,
  maxLine = 32 << 20,
  // Every JSONL object must at least carry these four fields.
  minRow = Buffer.byteLength('{"id":"x","type":"x","startUnix":0,"endUnix":0}'),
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

async function header(file: FileHandle, expected: string, prior?: Buffer) {
  const st = await file.stat({ bigint: true });
  check(revision(st) === expected, "changed");
  check(st.size > 0n && st.size <= maxEmbedded);
  // Re-check the original bytes in bounded chunks, including legacy documents.
  const bytes = Buffer.alloc(
    prior ? Math.min(65536, prior.length) : Number(st.size),
  );
  let offset = 0;
  while (offset < st.size) {
    const { bytesRead } = await file.read(
      bytes,
      prior ? 0 : offset,
      prior ? bytes.length : bytes.length - offset,
      offset,
    );
    check(bytesRead, "changed");
    if (prior)
      check(
        bytes
          .subarray(0, bytesRead)
          .equals(prior.subarray(offset, offset + bytesRead)),
        "changed",
      );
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
const knownKeys = new Set(archiveKeys.values());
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
  summary: Fields,
  records: unknown,
  visitRows?: (take: (row: Fields) => void) => Promise<void>,
  archiveZones?: unknown,
  analytics?: string[],
): Promise<Pair> {
  check(summary.day === day);
  check(
    numeric(records) &&
      Number.isSafeInteger(records) &&
      records >= 0 &&
      records <= maxRows,
  );
  const pair: Pair = {
    data: { totals: {}, sleep: [], workouts: [], gaps: [] },
    ids: [],
  };
  const collector = analytics ? collect(day, analytics) : undefined;
  const zones = new Map<string, Intl.DateTimeFormat>();
  if (archiveZones !== undefined)
    check(
      Array.isArray(archiveZones) &&
        archiveZones.every((z) => timeZone(z, zones)),
    );
  const ingestionZones = [...zones.values()];
  const bounds = new Map<
    string,
    { first: number; last: number; minStart: number; maxEnd: number }
  >();
  const gaps = new Set<Metric>(),
    seen = new Set<string>(),
    remaining = new Map<string, number>();
  let counted = 0;
  for (const [key, entry] of Object.entries(object(summary.types))) {
    const item = object(entry),
      count = item.records;
    check(
      knownKeys.has(key) &&
        numeric(count) &&
        Number.isSafeInteger(count) &&
        count > 0,
    );
    counted += count;
    check(counted <= records);
    remaining.set(key, count);
    const metric = selected.get(key);
    const missing = item.gaps ?? [];
    check(
      Array.isArray(missing) && missing.every((v) => typeof v === "string"),
    );
    if (item.firstUnix !== undefined || item.lastUnix !== undefined) {
      check(
        numeric(item.firstUnix) &&
          numeric(item.lastUnix) &&
          item.firstUnix >= -8.64e12 &&
          item.lastUnix <= 8.64e12 &&
          item.firstUnix <= item.lastUnix,
      );
      if (visitRows) {
        bounds.set(key, {
          first: item.firstUnix,
          last: item.lastUnix,
          minStart: Infinity,
          maxEnd: -Infinity,
        });
      } else if (ingestionZones.length) {
        // A sleep episode may start yesterday. All other types are filed by
        // start date. The export-time statistics zone can differ after travel.
        const stamp = key === "SleepAnalysis" ? item.lastUnix : item.firstUnix;
        check(ingestionZones.some((fmt) => fmt.format(stamp * 1000) === day));
      }
    }
    collector?.declare(key, item);
    if (!metric) continue;
    const permitted = allowed.includes(metric);
    if (permitted && missing.length) gaps.add(metric);
    if (metric === "sleep" || metric === "workouts") {
      if (!visitRows && permitted) gaps.add(metric);
      continue;
    }
    const value = item.dailyTotal,
      zone = item.timeZone;
    if (
      numeric(value) &&
      value >= 0 &&
      item.unit === units[metric] &&
      timeZone(zone, zones) &&
      item.method === "HKStatisticsCollectionQuery.cumulativeSum" &&
      !missing.includes("mergedDailyTotalUnavailable")
    ) {
      if (!visitRows && !ingestionZones.length && numeric(item.firstUnix))
        check(zones.get(zone)!.format(item.firstUnix * 1000) === day);
      if (permitted) pair.data.totals[metric] = { value, zone };
    } else {
      // A missing HealthKit total is a valid gap. Never promote a malformed
      // claim to a header-only result in the absence of matching detail.
      if (!visitRows)
        check(
          value === undefined &&
            (item.unit === undefined || item.unit === units[metric]) &&
            (item.method === undefined ||
              item.method === "HKStatisticsCollectionQuery.cumulativeSum") &&
            (zone === undefined || timeZone(zone, zones)),
        );
      if (permitted) gaps.add(metric);
    }
  }
  check(counted === records);
  if (!visitRows) {
    pair.data.integrity = "summary_only";
    pair.data.gaps = [...gaps];
    if (collector) pair.observations = collector.finish(pair.data);
    return pair;
  }
  await visitRows((row) => {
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
    const span = bounds.get(key);
    if (span) {
      span.minStart = Math.min(span.minStart, start);
      span.maxEnd = Math.max(span.maxEnd, end);
    }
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
    const projected = collector?.add(key, row, hasZone ? zone : undefined);
    if (projected || (metric && allowed.includes(metric)))
      pair.ids.push(hash(identity));
    if (!metric || !allowed.includes(metric)) return;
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
  check(seen.size === records && remaining.size === 0);
  for (const span of bounds.values())
    check(span.first === span.minStart && span.last === span.maxEnd);
  pair.data.gaps = [...gaps];
  if (collector) pair.observations = collector.finish(pair.data);
  return pair;
}

async function decode(
  day: string,
  allowed: Metric[],
  raw: Buffer,
  before: Awaited<ReturnType<typeof inspect>>,
  analytics?: string[],
): Promise<Pair> {
  const h = parse(raw),
    summary = object(h.summary);
  if (h.schema === "health-archive/daily-1") {
    const rows = h.samples;
    check(
      Array.isArray(rows) &&
        h.detail === undefined &&
        (h.day === undefined || h.day === day) &&
        (h.records === undefined || h.records === rows.length),
    );
    // The new writer publishes its sidecar first. Do not serve an older
    // embedded snapshot while the matching daily-2 header is still in transit.
    check(!before.evicted, "not_downloaded");
    check(!before.detail, "pending");
    const pair = await project(
      day,
      allowed,
      summary,
      rows.length,
      async (take) => {
        for (const row of rows) take(object(row));
      },
      undefined,
      analytics,
    );
    pair.data.integrity = "embedded_counts";
    return pair;
  }

  check(
    h.schema === "health-archive/daily-2" &&
      h.day === day &&
      raw.length <= maxHeader &&
      h.samples === undefined,
  );
  const { file, bytes, sha256 } = object(h.detail);
  check(
    file === day + ".samples.jsonl" &&
      typeof sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(sha256),
  );
  if (!before.detail) {
    // Only a genuinely absent or cloud-only sidecar reaches this branch.
    // A local detail must pass full checks, even if it is corrupt or stale.
    check(numeric(bytes) && Number.isSafeInteger(bytes) && numeric(h.records));
    const emptyHash = hash("");
    check(
      h.records === 0
        ? bytes === 0 && sha256 === emptyHash
        : bytes >= h.records * minRow &&
            bytes <= h.records * (maxLine + 1) &&
            sha256 !== emptyHash,
    );
    return project(
      day,
      allowed,
      summary,
      h.records,
      undefined,
      h.timeZones,
      analytics,
    );
  }
  const data = await open(before.files[1], flags);
  try {
    const st = await data.stat({ bigint: true });
    check(revision(st) === before.detail, "changed");
    check(bytes === Number(st.size));
    return await project(
      day,
      allowed,
      summary,
      h.records,
      (take) => visit(data, bytes, sha256, take),
      undefined,
      analytics,
    );
  } finally {
    await data.close();
  }
}

export async function readPair(
  root: string,
  day: string,
  allowed: Metric[],
  analytics?: string[],
): Promise<Pair> {
  try {
    const absolute = resolve(root);
    // Allow system aliases above the grant (e.g. macOS /var -> /private/var).
    const base = join(await realpath(dirname(absolute)), basename(absolute));
    const before = await inspect(base, day);
    const head = await open(before.files[0], flags);
    try {
      const raw = await header(head, before.head);
      const result = await decode(day, allowed, raw, before, analytics);
      await header(head, before.head, raw);
      check(before.fingerprint === (await fingerprint(base, day)), "changed");
      return result;
    } finally {
      await head.close();
    }
  } catch (e) {
    throw problem(e);
  }
}
