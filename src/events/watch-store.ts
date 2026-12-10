import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hash } from "../core/references.js";
import { day } from "./contract.js";
import {
  reconcile,
  matchesFile,
  type WatchRecord,
  type WatchSpec,
  type Snapshot,
  type Resource,
} from "./watches.js";

interface WatchRow {
  id: string;
  version: string;
  spec: string;
  paused: number;
  initialized: number;
  scope: string;
  resources: string;
  checked: number;
  health: string;
}
const scanLeaseMs = 90000;

function decode(row: WatchRow): WatchRecord {
  return {
    ...row,
    spec: JSON.parse(row.spec),
    resources: JSON.parse(row.resources),
    initialized: !!row.initialized,
    paused: !!row.paused,
  };
}
export class WatchStore {
  constructor(
    private db: DatabaseSync,
    private owner: string,
    private atomic: <T>(fn: () => T) => T,
    readonly consumer?: string,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS watches(id TEXT PRIMARY KEY, owner TEXT NOT NULL,version TEXT NOT NULL,
      spec TEXT NOT NULL,paused INTEGER DEFAULT 0,initialized INTEGER DEFAULT 0,scope TEXT DEFAULT '',
      resources TEXT DEFAULT '[]',checked INTEGER DEFAULT 0,health TEXT DEFAULT 'preparing');
      CREATE INDEX IF NOT EXISTS watches_owner ON watches(owner);
      CREATE TABLE IF NOT EXISTS watch_scans(watch TEXT PRIMARY KEY REFERENCES watches(id) ON DELETE CASCADE,lease TEXT NOT NULL,until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS watch_diagnostics(watch TEXT PRIMARY KEY REFERENCES watches(id) ON DELETE CASCADE,complete_at INTEGER,gap_at INTEGER,gap TEXT);
      CREATE TABLE IF NOT EXISTS watch_grants(watch TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,client TEXT NOT NULL,PRIMARY KEY(watch,client));
      CREATE TABLE IF NOT EXISTS watch_subscribers(sub TEXT PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,client TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_events(id TEXT PRIMARY KEY,watch TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
      observed INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS source_events_age ON source_events(observed);`);
  }
  claim(w: WatchRecord, now: number) {
    const lease = randomUUID();
    const result = this.db
      .prepare(
        "INSERT INTO watch_scans(watch,lease,until_ms) SELECT id,?,? FROM watches WHERE id=? AND owner=? AND version=? AND paused=0 ON CONFLICT(watch) DO UPDATE SET lease=excluded.lease,until_ms=excluded.until_ms WHERE watch_scans.until_ms<=?",
      )
      .run(lease, now + scanLeaseMs, w.id, this.owner, w.version, now);
    return result.changes ? lease : undefined;
  }
  release(id: string, lease: string) {
    this.db
      .prepare("DELETE FROM watch_scans WHERE watch=? AND lease=?")
      .run(id, lease);
  }
  canAccess(id: string) {
    return (
      !this.consumer ||
      !!this.db
        .prepare("SELECT 1 FROM watch_grants WHERE watch=? AND client=?")
        .get(id, this.consumer)
    );
  }
  assign(id: string, client: string, grant: boolean) {
    if (this.consumer || !this.get(id) || !/^[a-zA-Z0-9_-]{1,64}$/.test(client))
      throw Error("Invalid watch assignment.");
    this.atomic(() => {
      if (grant) {
        this.db
          .prepare("INSERT OR IGNORE INTO watch_grants VALUES(?,?)")
          .run(id, client);
        return;
      }
      this.db
        .prepare("DELETE FROM watch_grants WHERE watch=? AND client=?")
        .run(id, client);
      this.db
        .prepare(
          "DELETE FROM subscriptions WHERE owner=? AND json_extract(args,'$.watch_id')=? AND id IN (SELECT sub FROM watch_subscribers WHERE client=?)",
        )
        .run(this.owner, id, client);
    });
  }
  headers() {
    return (
      this.db
        .prepare(
          "SELECT id,owner,version,spec,paused,initialized,scope,'[]' AS resources,checked,health FROM watches WHERE owner=? ORDER BY rowid",
        )
        .all(this.owner) as unknown as WatchRow[]
    )
      .map(decode)
      .filter((w) => this.canAccess(w.id));
  }
  all() {
    return (
      this.db
        .prepare("SELECT * FROM watches WHERE owner=? ORDER BY rowid")
        .all(this.owner) as unknown as WatchRow[]
    )
      .map(decode)
      .filter((w) => this.canAccess(w.id));
  }
  get(id: string) {
    const row = this.db
      .prepare("SELECT * FROM watches WHERE owner=? AND id=?")
      .get(this.owner, id) as unknown as WatchRow | undefined;
    return row && this.canAccess(id) ? decode(row) : undefined;
  }
  create(spec: WatchSpec, snap: Snapshot, now: number) {
    return this.atomic(() => {
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO watches(id,owner,version,spec) VALUES(?,?,?,?)")
        .run(id, this.owner, randomUUID(), JSON.stringify(spec));
      this.apply(this.get(id)!, snap, now);
      return id;
    });
  }
  change(id: string, action: "pause" | "resume" | "remove") {
    this.atomic(() => {
      const w = this.get(id);
      if (!w) throw Error("Unknown watch.");
      if (
        (action === "resume" && !w.paused) ||
        (action === "pause" && w.paused)
      )
        return;
      const subs =
        "SELECT id FROM subscriptions WHERE owner=? AND json_extract(args,'$.watch_id')=?";
      if (action === "remove") {
        this.db
          .prepare("DELETE FROM subscriptions WHERE id IN (" + subs + ")")
          .run(this.owner, id);
        this.db
          .prepare("DELETE FROM watches WHERE owner=? AND id=?")
          .run(this.owner, id);
      } else {
        this.db
          .prepare("DELETE FROM deliveries WHERE sub IN (" + subs + ")")
          .run(this.owner, id);
        this.db
          .prepare(
            "UPDATE watches SET version=?,paused=?,initialized=0,resources='[]',health=? WHERE id=?",
          )
          .run(
            randomUUID(),
            Number(action === "pause"),
            action === "pause" ? "paused" : "preparing",
            id,
          );
      }
    });
  }
  edit(w: WatchRecord, spec: WatchSpec, snap: Snapshot, now: number) {
    if (!snap.complete)
      throw Error("Complete preview required for scope edit.");
    return this.atomic(() => {
      const sameLocation =
        w.scope === snap.scope &&
        w.spec.source === spec.source &&
        (spec.source !== "contacts" ||
          (w.spec.source === "contacts" &&
            w.spec.time_zone === spec.time_zone &&
            w.spec.local_time === spec.local_time &&
            w.spec.lead_days === spec.lead_days)) &&
        (spec.source !== "mail" ||
          (w.spec.source === "mail" &&
            spec.account_id === w.spec.account_id &&
            spec.folder_id === w.spec.folder_id));
      const empty = {
        ...w,
        spec,
        scope: snap.scope,
        resources: [],
        initialized: false,
      };
      const fresh = reconcile(empty, snap, now).items;
      const previous = new Map(
        (sameLocation ? w.resources : []).map((i) => [i.key, i]),
      );
      const retained = new Set<string>();
      const resources = fresh.map((item) => {
        const old = previous.get(item.key);
        if (!old) return item;
        retained.add(old.ref);
        return old;
      });
      const applied = this.db
        .prepare(
          "UPDATE watches SET spec=? WHERE owner=? AND id=? AND version=? AND paused=0",
        )
        .run(JSON.stringify(spec), this.owner, w.id, w.version);
      if (
        !applied.changes ||
        !this.apply(
          { ...w, spec, scope: snap.scope, initialized: true, resources },
          snap,
          now,
        )
      )
        throw Error("Watch changed concurrently. Retry.");
      const rows = this.db
        .prepare(
          "SELECT d.id,d.body FROM deliveries d JOIN subscriptions s ON s.id=d.sub WHERE s.owner=? AND json_extract(s.args,'$.watch_id')=? AND d.state='pending'",
        )
        .all(this.owner, w.id);
      const supersede = this.db.prepare(
        "UPDATE deliveries SET state='superseded' WHERE id=?",
      );
      for (const row of rows)
        if (!retained.has(JSON.parse(String(row.body)).data.resource_ref))
          supersede.run(String(row.id));
    });
  }
  commit(w: WatchRecord, snap: Snapshot, now: number) {
    return this.atomic(() => this.apply(w, snap, now));
  }
  private apply(w: WatchRecord, snap: Snapshot, now: number) {
    const { items, facts, baseline } = reconcile(w, snap, now);
    if (
      !snap.complete &&
      (w.spec.source === "drive" || w.spec.source === "mail")
    ) {
      this.degrade(w, "incomplete");
      return false;
    }
    const health = snap.complete ? (snap.coverage ?? "active") : "incomplete";
    const updated = this.db
      .prepare(
        "UPDATE watches SET version=?,scope=?,resources=?,checked=?,health=?,initialized=1 WHERE id=? AND owner=? AND version=? AND paused=0",
      )
      .run(
        randomUUID(),
        snap.scope,
        JSON.stringify(items),
        now,
        health,
        w.id,
        this.owner,
        w.version,
      );
    if (!updated.changes) return false;
    if (snap.complete)
      this.db
        .prepare(
          "INSERT INTO watch_diagnostics(watch,complete_at) VALUES(?,?) ON CONFLICT(watch) DO UPDATE SET complete_at=excluded.complete_at",
        )
        .run(w.id, now);
    let gap: string | undefined;
    if (baseline && w.initialized) {
      if (w.scope !== snap.scope) gap = "source_identity_changed";
      else if (w.health === "incomplete") gap = "incomplete_checkpoint";
      else gap = "retention_window_exceeded";
    } else if (snap.complete && w.initialized) {
      if (w.health === "restricted") gap = "source_unavailable";
      else if (w.health === "incomplete") gap = "incomplete_checkpoint";
      else if (now - w.checked > scanLeaseMs) gap = "observation_gap";
    }
    if (gap) {
      this.db
        .prepare("UPDATE watch_diagnostics SET gap_at=?,gap=? WHERE watch=?")
        .run(now, gap, w.id);
    }
    const subs = this.db
      .prepare(
        "SELECT id,name,args FROM subscriptions WHERE owner=? AND expires>? AND started<=? AND json_extract(args,'$.watch_id')=?",
      )
      .all(this.owner, now, now, w.id);
    const journal = this.db.prepare(
      "INSERT INTO source_events VALUES(?,?,?,?)",
    );
    const enqueue = this.db.prepare(
      "INSERT INTO deliveries(id,sub,body,valid_until) VALUES(?,?,?,?)",
    );
    if (baseline && w.initialized)
      this.db
        .prepare(
          "DELETE FROM deliveries WHERE sub IN (SELECT id FROM subscriptions WHERE owner=? AND json_extract(args,'$.watch_id')=?)",
        )
        .run(this.owner, w.id);
    for (const { name, item } of facts) {
      const id = randomUUID(),
        timestamp = new Date(now).toISOString();
      const data = {
        schema_version: 1,
        source_event_id: id,
        watch_id: w.id,
        resource_ref: item.ref,
        revision: item.revision,
        resource_sequence: item.sequence,
        observed_at: timestamp,
        reason:
          w.spec.source === "contacts"
            ? "birthday"
            : w.spec.source === "mail"
              ? "entered_inbox"
              : item.reason,
        ...(w.spec.source === "drive"
          ? { availability: item.local ? "local" : "unavailable" }
          : {}),
      };
      journal.run(id, w.id, now, JSON.stringify({ name, data }));
      for (const s of subs) {
        if (s.name !== name) continue;
        const args = JSON.parse(String(s.args));
        if (args.from && !item.senders?.includes(hash(args.from.toLowerCase())))
          continue;
        if (args.extensions && !matchesFile(item.key, args.extensions))
          continue;
        const eventId = hash([s.id, id]);
        enqueue.run(
          eventId,
          String(s.id),
          JSON.stringify({ eventId, name, timestamp, data, cursor: null }),
          Math.min(now + 7 * day, item.until ?? Infinity),
        );
      }
    }
    return true;
  }
  settling() {
    return this.db
      .prepare(
        `SELECT w.id,min(json_extract(r.value,'$.changed')+2000) AS due
      FROM watches w,json_each(w.resources) r WHERE w.owner=? AND w.paused=0 AND w.health='active'
      AND json_extract(r.value,'$.announced')=0 AND (json_extract(w.spec,'$.source')='notes' OR json_extract(r.value,'$.ready')=1)
      GROUP BY w.id`,
      )
      .all(this.owner) as unknown as { id: string; due: number }[];
  }
  expire(now: number) {
    this.db
      .prepare("DELETE FROM source_events WHERE observed<=?")
      .run(now - 7 * day);
  }
  degrade(w: WatchRecord, health = "restricted") {
    // An unavailable source cannot repair an already incomplete checkpoint.
    this.db
      .prepare(
        "UPDATE watches SET health=? WHERE id=? AND owner=? AND version=? AND health<>'incomplete'",
      )
      .run(health, w.id, this.owner, w.version);
  }
  lookup(ref: string): { watch: WatchRecord; item: Resource } | undefined {
    const row = this.db
      .prepare(
        "SELECT w.* FROM watches w WHERE owner=? AND paused=0 AND initialized=1 AND EXISTS (SELECT 1 FROM json_each(w.resources) WHERE json_extract(value,'$.ref')=?)",
      )
      .get(this.owner, ref) as unknown as WatchRow | undefined;
    if (!row || !this.canAccess(row.id)) return;
    const watch = decode(row);
    return { watch, item: watch.resources.find((i) => i.ref === ref)! };
  }
  summary(w: WatchRecord) {
    const subscriptions = this.db
      .prepare(
        "SELECT s.id,s.name,s.expires,c.client FROM subscriptions s LEFT JOIN watch_subscribers c ON c.sub=s.id WHERE s.owner=? AND json_extract(s.args,'$.watch_id')=? AND (? IS NULL OR c.client=?) ORDER BY s.id",
      )
      .all(this.owner, w.id, this.consumer ?? null, this.consumer ?? null)
      .map((s) => ({
        subscription_id: s.id,
        consumer: s.client,
        event: s.name,
        expires_at: new Date(Number(s.expires)).toISOString(),
        deliveries: this.db
          .prepare(
            "SELECT state,count(*) AS count FROM deliveries WHERE sub=? GROUP BY state",
          )
          .all(String(s.id)),
      }));
    const diag = this.db
      .prepare(
        "SELECT complete_at,gap_at,gap FROM watch_diagnostics WHERE watch=?",
      )
      .get(w.id);
    return {
      subscriptions,
      last_complete_scan_at: diag?.complete_at
        ? new Date(Number(diag.complete_at)).toISOString()
        : null,
      last_gap: diag?.gap
        ? { at: new Date(Number(diag.gap_at)).toISOString(), reason: diag.gap }
        : null,
      watch_id: w.id,
      label: w.spec.label,
      source: w.spec.source,
      status: w.health,
      last_scan_at: w.checked ? new Date(w.checked).toISOString() : null,
      observed_resources: w.resources.length,
    };
  }
}
