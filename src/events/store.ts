import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { WatchStore } from "./watch-store.js";
import { openDatabase } from "../core/sqlite.js";
import { hash } from "../core/references.js";
import type { EventName, Occurrence, Topic } from "./contract.js";

export interface Destination {
  url: string;
  secret: string;
  previous?: string;
  rotateUntil?: number;
}
export interface Subscription {
  id: string;
  name: EventName;
  args: string;
  started: number;
  expires: number;
  target: string;
  version: string;
}
export interface Delivery {
  id: string;
  body: string;
  tries: number;
  valid_until: number;
}
export class EventStore {
  private db;
  private key: Buffer;
  readonly watches: WatchStore;
  constructor(
    path: string,
    private owner: string,
    material: string,
    readonly consumer?: string,
  ) {
    this.key = Buffer.from(
      hkdfSync("sha256", material, owner, "apple2agent event callbacks v1", 32),
    );
    this.db = openDatabase(path);
    this.db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS subscriptions(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL,
        started INTEGER NOT NULL, expires INTEGER NOT NULL, target TEXT NOT NULL,
        version TEXT NOT NULL, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS deliveries(
        id TEXT PRIMARY KEY, sub TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        body TEXT NOT NULL, valid_until INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
        next_try INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending');
      CREATE TABLE IF NOT EXISTS callback_proofs(proof TEXT PRIMARY KEY,valid_until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS worker_status(owner TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, scan_failures INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS deliveries_by_sub ON deliveries(sub,state,next_try);`);
    this.watches = new WatchStore(
      this.db,
      this.owner,
      (fn) => this.transaction(fn),
      consumer,
    );
  }
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private seal(id: string, value: Destination) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(id));
    const bytes = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
  }
  destination(s: Subscription): Destination {
    const bytes = Buffer.from(s.target, "base64"),
      decipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        bytes.subarray(0, 12),
      );
    decipher.setAAD(Buffer.from(s.id));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString("utf8"),
    );
  }
  callbackProof(url: string, secret: string) {
    const key = hash(
      this.consumer
        ? [this.owner, this.consumer, url, secret]
        : [this.owner, url, secret],
    );
    const row = this.db
      .prepare("SELECT valid_until FROM callback_proofs WHERE proof=?")
      .get(key);
    return { key, until: Number(row?.valid_until ?? 0) };
  }
  identity(t: Topic, url: string) {
    return hash(
      this.consumer
        ? [this.owner, this.consumer, t, url]
        : [this.owner, t, url],
    );
  }
  get(id: string) {
    return this.db
      .prepare("SELECT * FROM subscriptions WHERE owner=? AND id=?")
      .get(this.owner, id) as unknown as Subscription | undefined;
  }
  save(
    id: string,
    t: Topic,
    dest: Destination,
    now: number,
    expires: number,
    proof: { key: string; until: number },
    expected?: string,
  ) {
    this.transaction(() => {
      const old = this.get(id);
      if (old?.version !== expected)
        throw new Error("Subscription changed concurrently. Retry.");
      if (old && old.expires <= now) this.remove(id);
      this.db
        .prepare(
          "INSERT INTO callback_proofs(proof,valid_until) VALUES(?,?) ON CONFLICT(proof) DO UPDATE SET valid_until=MAX(valid_until,excluded.valid_until)",
        )
        .run(proof.key, proof.until);
      this.db
        .prepare(
          `INSERT INTO subscriptions(id,owner,name,args,started,expires,target,version) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET expires=excluded.expires,target=excluded.target,version=excluded.version`,
        )
        .run(
          id,
          this.owner,
          t.name,
          JSON.stringify(t.arguments),
          now,
          expires,
          this.seal(id, dest),
          randomUUID(),
        );
      if (this.consumer) {
        if (
          !("watch_id" in t.arguments) ||
          !this.watches.canAccess(t.arguments.watch_id)
        )
          throw Error("Watch grant changed.");
        this.db
          .prepare(
            "INSERT OR REPLACE INTO watch_subscribers(sub,client) VALUES(?,?)",
          )
          .run(id, this.consumer);
      }
    });
  }
  remove(id: string) {
    this.db
      .prepare("DELETE FROM subscriptions WHERE owner=? AND id=?")
      .run(this.owner, id);
  }
  collect(now: number) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM subscriptions WHERE expires<=?").run(now);
      this.db
        .prepare("DELETE FROM callback_proofs WHERE valid_until<=?")
        .run(now);
      this.db
        .prepare(
          "DELETE FROM deliveries WHERE valid_until<=? AND sub IN (SELECT id FROM subscriptions WHERE owner=?)",
        )
        .run(now, this.owner);
    });
    return this.db
      .prepare(
        "SELECT * FROM subscriptions WHERE owner=? AND expires>? ORDER BY id",
      )
      .all(this.owner, now) as unknown as Subscription[];
  }
  claim(s: Subscription, lease: string, now: number) {
    return (
      this.db
        .prepare(
          `UPDATE subscriptions SET lease=?,lease_until=? WHERE id=? AND version=? AND expires>? AND lease_until<=?`,
        )
        .run(lease, now + 120000, s.id, s.version, now, now).changes === 1
    );
  }
  active(s: Subscription, lease: string, now: number) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM subscriptions WHERE id=? AND version=? AND lease=? AND lease_until>? AND expires>?",
      )
      .get(s.id, s.version, lease, now, now);
  }
  release(id: string, lease: string) {
    this.db
      .prepare(
        "UPDATE subscriptions SET lease=NULL,lease_until=0 WHERE id=? AND lease=?",
      )
      .run(id, lease);
  }
  record(
    s: Subscription,
    lease: string,
    occurrences: Occurrence[],
    now: number,
  ) {
    return this.transaction(() => {
      const visible = new Set<string>();
      if (!this.active(s, lease, now)) return visible;
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO deliveries(id,sub,body,valid_until) VALUES(?,?,?,?)",
      );
      for (const c of occurrences) {
        if (c.timestamp < s.started || c.timestamp > now || c.validUntil <= now)
          continue;
        const id = hash([s.id, c.entity, c.timestamp]);
        const body = JSON.stringify({
          eventId: id,
          name: s.name,
          timestamp: new Date(c.timestamp).toISOString(),
          data: { ...c.data, observed_at: new Date(now).toISOString() },
          cursor: null,
        });
        insert.run(id, s.id, body, c.validUntil);
        visible.add(id);
      }
      return visible;
    });
  }
  pending(id: string, now: number) {
    return this.db
      .prepare(
        "SELECT id,body,tries,valid_until FROM deliveries WHERE sub=? AND state='pending' AND next_try<=? AND valid_until>? ORDER BY next_try,rowid",
      )
      .all(id, now, now) as unknown as Delivery[];
  }
  finish(
    s: Subscription,
    lease: string,
    d: Delivery,
    status: number,
    now: number,
  ) {
    this.transaction(() => {
      if (!this.active(s, lease, now)) return;
      if (status === 410) {
        this.remove(s.id);
        return;
      }
      const accepted = status >= 200 && status < 300;
      const transient =
        status === 0 || status === 408 || status === 429 || status >= 500;
      const tries = d.tries + 1;
      const state = accepted
        ? "accepted"
        : transient && tries < 12
          ? "pending"
          : "failed";
      const delay = Math.min(3600000, 5000 * 2 ** (tries - 1));
      this.db
        .prepare("UPDATE deliveries SET state=?,tries=?,next_try=? WHERE id=?")
        .run(state, tries, now + delay, d.id);
    });
  }
  queued(id: string, sub: string) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM deliveries WHERE id=? AND sub=? AND state='pending'",
      )
      .get(id, sub);
  }
  supersede(id: string, sub: string) {
    this.db
      .prepare(
        "UPDATE deliveries SET state='superseded' WHERE id=? AND sub=? AND state='pending'",
      )
      .run(id, sub);
  }
  checked(now: number, failures: number) {
    this.db
      .prepare(
        `INSERT INTO worker_status(owner,checked_at,scan_failures) VALUES(?,?,?)
      ON CONFLICT(owner) DO UPDATE SET checked_at=excluded.checked_at,scan_failures=excluded.scan_failures`,
      )
      .run(this.owner, now, failures);
  }
  status(now: number) {
    const active = this.db
      .prepare(
        "SELECT count(*) AS n FROM subscriptions WHERE owner=? AND expires>?",
      )
      .get(this.owner, now)?.n;
    const deliveries = this.db
      .prepare(
        `SELECT state,count(*) AS count FROM deliveries JOIN subscriptions ON subscriptions.id=deliveries.sub
      WHERE owner=? AND expires>? AND valid_until>? GROUP BY state`,
      )
      .all(this.owner, now, now);
    const worker = this.db
      .prepare(
        "SELECT checked_at,scan_failures FROM worker_status WHERE owner=?",
      )
      .get(this.owner);
    return {
      active_subscriptions: active,
      deliveries,
      last_cycle_at: worker
        ? new Date(Number(worker.checked_at)).toISOString()
        : null,
      last_cycle_scan_failures: worker?.scan_failures ?? null,
    };
  }
  close() {
    this.db.close();
  }
}
