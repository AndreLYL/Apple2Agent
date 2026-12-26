import type { Observation } from "./collect.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { openDatabase } from "../core/sqlite.js";
import { AppError } from "../core/errors.js";
import { current, indexPath, sourceReady, type Grant } from "./access.js";
import { fingerprints, PairError, readPair } from "./pair.js";
import type { IndexedDay, Pair, State } from "./types.js";

const schema = `
  CREATE TABLE IF NOT EXISTS days(day TEXT PRIMARY KEY, revision TEXT, state TEXT NOT NULL, data TEXT);
  CREATE TABLE IF NOT EXISTS observations(day TEXT, metric TEXT, value TEXT NOT NULL,hours TEXT, PRIMARY KEY(day,metric)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS by_metric ON observations(metric,day);
  CREATE TABLE IF NOT EXISTS ids(day TEXT, id BLOB, PRIMARY KEY(day,id)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS by_sample ON ids(id,day);
  CREATE TABLE IF NOT EXISTS conflicts(a TEXT,b TEXT,PRIMARY KEY(a,b)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS other_day ON conflicts(b);
  CREATE VIEW IF NOT EXISTS coverage AS
    SELECT day, CASE WHEN state IN ('verified','summary_only') AND (
      EXISTS(SELECT 1 FROM conflicts WHERE a=day) OR EXISTS(SELECT 1 FROM conflicts WHERE b=day)
    ) THEN 'conflict' ELSE state END AS state, data FROM days;
  CREATE TABLE IF NOT EXISTS scan(key INTEGER PRIMARY KEY, started TEXT, finished TEXT, phase TEXT NOT NULL);
`;

function write(db: DatabaseSync, fn: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

async function discover(root: string) {
  const days = new Set<string>();
  const placeholders = new Set<string>();
  for (const year of await readdir(root, { withFileTypes: true })) {
    if (!/^\d{4}$/.test(year.name) || !year.isDirectory()) continue;
    const yp = join(root, year.name);
    for (const month of await readdir(yp, { withFileTypes: true })) {
      if (!/^(0[1-9]|1[012])$/.test(month.name) || !month.isDirectory())
        continue;
      for (const file of await readdir(join(yp, month.name))) {
        const placeholder =
          /^\.(\d{4}-\d{2}-\d{2})\.(?:json|samples\.jsonl)\.icloud$/.exec(file);
        if (placeholder?.[1]?.startsWith(year.name + "-" + month.name + "-")) {
          placeholders.add(placeholder[1]);
          days.add(placeholder[1]);
        }
        const match = /^(\d{4}-\d{2}-\d{2})\.(?:json|samples\.jsonl)$/.exec(
          file,
        );
        if (match && match[1]!.startsWith(year.name + "-" + month.name + "-"))
          days.add(match[1]!);
      }
    }
  }
  return { found: days, placeholders };
}

// Cloud clients can touch or replace a header without changing its bytes.
// Only a fully validated day may clear a prior rejection, never metadata.
const rejected = "rejected:*";
const indexVersion = 4;

function install(db: DatabaseSync, day: string, rev: string, pair: Pair) {
  db.prepare("DELETE FROM observations WHERE day=?").run(day);
  if (pair.observations) {
    const put = db.prepare(
      "INSERT INTO observations(day,metric,value,hours) VALUES(?,?,?,?)",
    );
    for (const [metric, { hours, ...value }] of Object.entries(
      pair.observations,
    ))
      put.run(
        day,
        metric,
        JSON.stringify(value),
        hours ? JSON.stringify(hours) : null,
      );
  }
  if (pair.data.integrity === "summary_only") {
    // No samples or old projected values survive. Keep only previously known
    // opaque identity evidence so eviction cannot clear a cross-day conflict.
    db.prepare(
      "UPDATE days SET revision=?,state='summary_only',data=? WHERE day=?",
    ).run(rev, JSON.stringify(pair.data), day);
    return;
  }
  // Replace a complete day in one commit. Keep unresolved cross-day IDs in
  // quarantine until the other side has also been replaced or cleared.
  db.prepare("DELETE FROM conflicts WHERE a=? OR b=?").run(day, day);
  db.prepare("DELETE FROM ids WHERE day=?").run(day);
  const put = db.prepare("INSERT INTO ids VALUES (?,?)");
  for (const id of pair.ids) put.run(day, Buffer.from(id, "hex"));
  db.prepare(
    `INSERT OR IGNORE INTO conflicts
      SELECT x.day,y.day FROM ids x JOIN ids y ON x.id=y.id
      WHERE x.day=? AND x.day<>y.day`,
  ).run(day);
  db.prepare(
    "UPDATE days SET revision=?,state='verified',data=? WHERE day=?",
  ).run(rev, JSON.stringify(pair.data), day);
}

function problem(e: unknown): State {
  return e instanceof PairError ? e.state : "unavailable";
}
const stamp = () => new Date().toISOString();

function counts(db: DatabaseSync) {
  return Object.fromEntries(
    db
      .prepare("SELECT state, count(*) AS n FROM coverage GROUP BY state")
      .all()
      .map((row) => [row.state, row.n]),
  );
}

function unavailable(): never {
  throw new AppError(
    "HEALTH_SOURCE_UNAVAILABLE",
    "The archive is unavailable or its folder identity changed.",
    "Check iCloud Drive locally. Reauthorize only after checking the source.",
  );
}

/** Only a local CLI command or a separate, permission-bound worker calls this. */
export async function syncArchive(
  dir: string,
  grant: Grant,
  signal?: AbortSignal,
) {
  const path = indexPath(dir, grant);
  const check = () => {
    signal?.throwIfAborted();
    current(dir, grant);
    if (!sourceReady(grant)) unavailable();
  };
  check();
  // A SQLite lock on a separate, empty file never blocks snapshot readers.
  // Process exits release it, including an interrupted five-year import.
  const lock = openDatabase(path + ".lock");
  try {
    lock.exec("PRAGMA busy_timeout=0");
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if ((e as { errcode?: number }).errcode === 5)
        throw new AppError(
          "HEALTH_BUSY",
          "A health scan is already in progress.",
          "Check health status.",
          true,
        );
      throw e;
    }
    check();
    const db = openDatabase(path);
    let started = false;
    try {
      // Derived data only. WAL with NORMAL durability plus bounded batches avoids
      // committing one random-index checkpoint per day during the first import.
      db.exec("PRAGMA cache_size=-32768; PRAGMA synchronous=NORMAL;");
      const version = Number(
        db.prepare("PRAGMA user_version").get()?.user_version,
      );
      if (version > indexVersion) unavailable();
      if (version < indexVersion) {
        // Revalidate old projections once under the stricter pair checks.
        // Keep duplicate evidence and rejected days even if their last scan
        // only saw a placeholder or a missing file.
        write(db, () =>
          db.exec(
            "DROP VIEW IF EXISTS coverage;" +
              schema +
              `UPDATE days SET revision=CASE
                WHEN state='invalid' OR revision LIKE 'rejected:%' THEN '${rejected}'
                ELSE NULL END, state='changed',data=NULL;
               UPDATE scan SET phase='checking',finished=NULL;
               PRAGMA user_version=${indexVersion};`,
          ),
        );
      } else db.exec(schema);
      db.prepare(
        "INSERT OR REPLACE INTO scan(key,started,phase) VALUES(1,?,'checking')",
      ).run(stamp());
      started = true;
      const known = new Map(
        db
          .prepare("SELECT day,state,revision FROM days")
          .all()
          .map((row) => [String(row.day), row]),
      );
      const { found, placeholders } = await discover(grant.root);
      const days = [...new Set([...found, ...known.keys()])].sort().reverse();
      const update =
        db.prepare(`INSERT INTO days(day,state,revision) VALUES(?,?,?)
        ON CONFLICT(day) DO UPDATE SET state=excluded.state,
          revision=COALESCE(excluded.revision,days.revision),data=NULL`);
      const mark = (day: string, state: State) => {
        update.run(day, state, state === "invalid" ? rejected : null);
        db.prepare("DELETE FROM observations WHERE day=?").run(day);
      };
      const queue = new Map<string, string>();
      let reused = 0;
      // Invalidate stale projections before the more expensive body reads.
      for (let start = 0; start < days.length; start += 32) {
        check();
        const batch = await fingerprints(
          grant.root,
          days.slice(start, start + 32),
        );
        check();
        write(db, () => {
          for (const { day, revision, state } of batch) {
            const old = known.get(day);
            if (
              revision &&
              (old?.state === "verified" || old?.state === "summary_only") &&
              old.revision === revision
            ) {
              reused++;
              continue;
            }
            const status =
              placeholders.has(day) && state === "pending"
                ? "not_downloaded"
                : (state ?? (old?.revision ? "changed" : "pending"));
            if (old?.state !== status) mark(day, status);
            if (revision) queue.set(day, revision);
          }
        });
      }
      db.exec("UPDATE scan SET phase='importing' WHERE key=1");
      let imported = 0,
        bufferedIds = 0;
      const pending: { day: string; revision: string; pair: Pair }[] = [];
      async function flush() {
        if (!pending.length) return;
        const ready = await fingerprints(
          grant.root,
          pending.map((item) => item.day),
        );
        check();
        write(db, () => {
          pending.forEach(({ day, revision, pair }, i) => {
            if (ready[i]?.revision !== revision) {
              mark(day, "changed");
              return;
            }
            install(db, day, revision, pair);
            imported++;
          });
        });
        pending.length = 0;
        bufferedIds = 0;
      }
      for (const [day, revision] of queue) {
        check();
        let pair: Pair;
        try {
          pair = await readPair(
            grant.root,
            day,
            grant.allowed,
            grant.analytics,
          );
          if (
            pair.data.integrity === "summary_only" &&
            known.get(day)?.revision === rejected
          )
            throw new PairError("invalid");
        } catch (e) {
          check();
          mark(day, problem(e));
          continue;
        }
        pending.push({ day, revision, pair });
        bufferedIds += pair.ids.length;
        const n = imported + pending.length;
        if (
          n === 1 ||
          n === 7 ||
          n === 35 ||
          pending.length >= 32 ||
          bufferedIds >= 32_768
        )
          await flush();
      }
      await flush();
      check();
      db.prepare("UPDATE scan SET finished=?,phase='scanned' WHERE key=1").run(
        stamp(),
      );
      return {
        discovered: found.size,
        imported,
        reused,
        days: counts(db),
        history_complete: null,
      };
    } catch (e) {
      if (started)
        db.prepare("UPDATE scan SET finished=?,phase='failed' WHERE key=1").run(
          stamp(),
        );
      throw e;
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

export function snapshot(
  dir: string,
  grant: Grant,
  from: string,
  to: string,
  request?: { ids: string[]; hourly: boolean },
) {
  // A single SQLite read transaction covers both the original and extended projections.
  const observations = new Map<string, Map<string, Observation>>();
  if (request)
    for (const id of request.ids) {
      if (!grant.analytics?.includes(id)) unavailable();
      observations.set(id, new Map());
    }
  const path = indexPath(dir, grant);
  const days: IndexedDay[] = [];
  const available = sourceReady(grant);
  const empty = {
    days,
    observations,
    meta: {
      source_available: available,
      state: available ? "not_indexed" : "unavailable",
    },
  };
  if (!available || !existsSync(path)) return empty;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000; BEGIN");
    if (db.prepare("PRAGMA user_version").get()?.user_version !== indexVersion)
      return empty;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='scan'").get())
      return empty;
    const scan = db
      .prepare("SELECT started,finished,phase FROM scan WHERE key=1")
      .get();
    if (!scan) return empty;
    // A killed metadata scan cannot bless a cached revision. No results
    // until both files of every known day have been checked this pass.
    const visible = scan.phase === "scanned" || scan.phase === "importing";
    const meta = {
      source_available: true,
      state: scan.phase,
      scan_started: scan.started,
      scan_finished: scan.finished,
      days: visible ? counts(db) : {},
      ...(visible
        ? db
            .prepare(
              "SELECT min(day) AS first_verified_day,max(day) AS latest_verified_day FROM coverage WHERE state='verified'",
            )
            .get()
        : {}),
    };
    if (visible) {
      for (const row of db
        .prepare(
          "SELECT day,state,data FROM coverage WHERE day BETWEEN ? AND ? ORDER BY day",
        )
        .all(from, to)) {
        const day = String(row.day),
          state = row.state as State;
        days.push(
          state === "verified" || state === "summary_only"
            ? { day, state, data: JSON.parse(String(row.data)) }
            : { day, state },
        );
      }
    }
    if (visible && request?.ids.length) {
      const placeholders = request.ids.map(() => "?").join(",");
      const select =
        db.prepare(`SELECT o.day, o.metric, o.value ${request.hourly ? ",o.hours" : ""}
         FROM observations o JOIN coverage c ON o.day=c.day
         WHERE c.state IN ('verified','summary_only') AND o.day BETWEEN ? AND ?
         AND o.metric IN (${placeholders})`);
      for (const r of select.iterate(from, to, ...request.ids)) {
        const row: Observation = JSON.parse(String(r.value));
        if (request.hourly && r.hours) row.hours = JSON.parse(String(r.hours));
        observations.get(String(r.metric))!.set(String(r.day), row);
      }
    }
    db.exec("COMMIT");
    current(dir, grant);
    if (!sourceReady(grant)) unavailable();
    return { days, meta, observations };
  } finally {
    db.close();
  }
}
