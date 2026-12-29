import { Temporal } from "@js-temporal/polyfill";
import { join } from "node:path";
import { watch as watchDirectory } from "node:fs";
import type { Application } from "../app.js";
import type { References } from "../core/references.js";
import type { NativeBridge } from "../core/native.js";
import { requireGrant } from "../core/context.js";
import { requireDriveRoot } from "../health/drive-guard.js";
import type { MailHub } from "../modules/mail-hub.js";
import {
  matchesFile,
  type WatchSpec,
  type WatchAdapter,
  type Sample,
  type WatchRecord,
  type Resource,
  type Snapshot,
} from "./watches.js";

type Drive = Extract<WatchSpec, { source: "drive" }>;
export class AppleWatchSources implements WatchAdapter {
  constructor(
    private app: Application,
    private refs: References,
    private native: NativeBridge,
    private mail: MailHub,
    private directory: string,
  ) {}
  supports(source: WatchSpec["source"]) {
    return (
      this.app.enabledModules.includes(source) &&
      this.app
        .context(new AbortController().signal)
        .capabilities.has(`${source}:read`)
    );
  }
  authorized(w: WatchSpec, signal: AbortSignal) {
    if (!this.supports(w.source)) return false;
    const ctx = this.app.context(signal);
    try {
      switch (w.source) {
        case "drive":
          this.root(w, signal);
          break;
        case "mail":
          this.mail.checkInbox(ctx, w.account_id, w.folder_id);
          break;
        case "contacts":
          requireGrant(
            ctx,
            "addressbooks",
            this.refs.decode<string>("addressbook", w.addressbook_id),
          );
          break;
        case "notes": {
          const id = this.refs.decode<{ id: string }>(
            "notes-folder",
            w.folder_id,
          ).id;
          if (ctx.grants?.denied_notes_folders?.includes(id)) return false;
          if (
            !ctx.grants?.notes_folders?.includes(id) &&
            !this.app.state
              .get<string[]>(
                `created:${ctx.owner_id}:${ctx.account_id}:notes_folders`,
              )
              ?.includes(id)
          )
            return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  private root(w: Drive, signal: AbortSignal) {
    if (!this.supports("drive")) throw Error("Drive unavailable.");
    const root = this.refs.decode<{ path: string }>(
      "drive-root",
      w.root_id,
    ).path;
    requireDriveRoot(this.app.context(signal), this.directory, root);
    return root;
  }
  wake(w: WatchSpec, signal: AbortSignal, notify: () => void) {
    if (w.source !== "drive") return;
    const watcher = watchDirectory(
      join(this.root(w, signal), w.path),
      { recursive: w.recursive, signal },
      () => notify(),
    );
    watcher.on("error", () => {
      watcher.close();
      notify();
    });
    return () => watcher.close();
  }
  private async driveScan(
    w: Drive,
    signal: AbortSignal,
    previous?: WatchRecord,
  ): Promise<Snapshot> {
    const root = this.root(w, signal),
      ctx = this.app.context(signal);
    const known = new Map(previous?.resources.map((item) => [item.key, item]));
    const directories = [""],
      entries: Sample[] = [];
    let scope: string | undefined = previous?.scope || undefined,
      legacyScope: string | undefined;
    for (const folder of directories) {
      let after: string | null = null,
        stamp: string | undefined;
      do {
        const page: {
          scope: string;
          legacy_scope: string;
          stamp: string;
          next: string | null;
          items: any[];
        } = await this.native.call(ctx, "drive", "watch_page", {
          root,
          watch_path: w.path,
          path: folder,
          after,
          page_stamp: stamp,
          watch_scope: scope,
        });
        scope = page.scope;
        legacyScope = page.legacy_scope;
        stamp = page.stamp;
        const changed: Sample[] = [];
        for (const row of page.items) {
          const key = [folder, row.name].filter(Boolean).join("/");
          if (row.directory) {
            if (w.recursive && !w.exclude.includes(key)) directories.push(key);
            continue;
          }
          if (!matchesFile(key, w.extensions)) continue;
          const local = row.sync_state === "local";
          const prior = known.get(key);
          const ready = local && row.size <= 4194304;
          const sample: Sample = {
            key,
            digest: prior?.digest,
            identity: row.identity,
            guard: row.revision,
            mode: row.mode,
            version: row.content_version,
            local,
            ready,
          };
          entries.push(sample);
          if (
            ready &&
            previous?.initialized &&
            (!prior || prior.guard !== row.revision || !prior.ready)
          )
            changed.push(sample);
        }
        if (changed.length) {
          const { digests } = await this.native.call<{
            digests: (string | null)[];
          }>(ctx, "drive", "watch_digests", {
            root,
            watch_path: w.path,
            watch_scope: scope,
            items: changed.map((item) => ({
              path: item.key,
              revision: item.guard,
            })),
          });
          if (digests.length !== changed.length)
            throw Error("Incomplete file digest page.");
          for (const [index, item] of changed.entries()) {
            item.digest = digests[index] ?? undefined;
            item.ready = !!item.digest;
          }
        }
        after = page.next;
      } while (after !== null);
    }
    return { entries, scope: scope!, legacyScope, complete: true };
  }
  private call(name: string, args: unknown, signal: AbortSignal) {
    const tool = this.app.tools[name];
    if (!tool) throw Error("Source unavailable.");
    return tool.run(this.app.context(signal), tool.schema.parse(args));
  }
  async observe(
    w: WatchSpec,
    now: number,
    signal: AbortSignal,
    previous?: WatchRecord,
  ): Promise<Snapshot> {
    if (!this.supports(w.source)) throw Error("Source unavailable.");
    switch (w.source) {
      case "drive":
        return this.driveScan(w, signal, previous);
      case "mail":
        return this.mail.inboxMembership(
          this.app.context(signal),
          w.account_id,
          w.folder_id,
          previous?.initialized
            ? {
                scope: previous.scope,
                keys: new Set(previous.resources.map((i) => i.key)),
              }
            : undefined,
        );
      case "notes": {
        const out = await this.call(
          "notes_list_notes",
          { folder_id: w.folder_id, limit: 200 },
          signal,
        );
        return {
          scope: w.folder_id,
          complete: out.complete,
          entries: out.notes
            .filter(
              (n: any) =>
                !n.locked &&
                (!w.note_id || n.id === w.note_id) &&
                n.folder_id === w.folder_id,
            )
            .map((n: any) => ({ key: n.id, version: n.modified })),
        };
      }
      case "contacts": {
        const today = Temporal.Instant.fromEpochMilliseconds(now)
          .toZonedDateTimeISO(w.time_zone)
          .toPlainDate();
        const date = today.add({ days: w.lead_days });
        const out = await this.call(
          "contacts_list_birthdays",
          { addressbook_id: w.addressbook_id, from: date.toString(), days: 1 },
          signal,
        );
        return {
          scope: w.addressbook_id,
          complete: out.complete,
          entries: out.birthdays
            .filter(
              (c: any) =>
                c.revision && (!w.contact_id || c.id === w.contact_id),
            )
            .map((c: any) => ({
              key: c.id,
              version: c.revision,
              occurrence: c.next_birthday,
              due: today.toZonedDateTime({
                timeZone: w.time_zone,
                plainTime: w.local_time,
              }).epochMilliseconds,
              until: today.add({ days: 1 }).toZonedDateTime(w.time_zone)
                .epochMilliseconds,
            })),
        };
      }
    }
  }
  async read(
    w: WatchSpec,
    scope: string,
    item: Resource,
    content: boolean,
    signal: AbortSignal,
    probe = false,
  ) {
    if (!this.supports(w.source)) return { status: "unavailable" };
    try {
      if (w.source === "drive") {
        const args = {
          root: this.root(w, signal),
          watch_path: w.path,
          watch_scope: scope,
          path: item.key,
        };
        const ctx = this.app.context(signal);
        const info = await this.native.call(
          ctx,
          "drive",
          probe ? "watch_probe" : "info",
          args,
        );
        if (probe && info.sync_state !== "local")
          return { status: "not_ready" };
        const version = String(info.revision).split(":").slice(0, 5).join(":");
        if (
          version !== item.version ||
          (item.guard && item.guard !== info.revision && !item.digest) ||
          info.directory
        )
          return { status: "stale_revision" };
        if (content && (info.sync_state !== "local" || info.size > 4194304))
          return { status: "not_ready" };
        const checkHash = !!item.digest && item.guard !== info.revision;
        const value =
          content || checkHash
            ? await this.native.call(
                ctx,
                "drive",
                content ? "read" : "watch_digest",
                { ...args, expected_revision: info.revision, download: false },
              )
            : info;
        if (
          (content || checkHash) &&
          item.digest &&
          info.sync_state === "local" &&
          value.sha256 !== item.digest
        )
          return { status: "stale_revision" };
        if (
          value.sync_state !== info.sync_state ||
          value.revision !== info.revision
        )
          return { status: "stale_revision" };
        return { status: "ok", value };
      }
      if (w.source === "notes") {
        const notes = this.app.modules.find(
          (m) => m.domain === "notes",
        ) as import("../modules/notes.js").NotesModule;
        const n = await notes.readWatched(
          this.app.context(signal),
          w.folder_id,
          item.key,
          item.version,
          content,
        );
        if (n.locked || n.folder_id !== w.folder_id)
          return { status: "unavailable" };
        if (n.modified !== item.version) return { status: "stale_revision" };
        return {
          status: "ok",
          value: content ? n : { modified: n.modified, title: n.title },
        };
      }
      if (w.source === "contacts") {
        const c = await this.call(
          "contacts_get_contact",
          { id: item.key },
          signal,
        );
        if (c.revision !== item.version) return { status: "stale_revision" };
        return { status: "ok", value: content ? c : { kind: c.kind } };
      }
      const m = await this.mail.readWatched(
        this.app.context(signal),
        w.account_id,
        w.folder_id,
        item.key,
        content,
      );
      if (m.message_ref !== item.key) return { status: "unavailable" };
      return {
        status: "ok",
        value: content ? m : { subject: m.subject, date: m.date ?? m.received },
      };
    } catch (e) {
      signal.throwIfAborted();
      const code = (e as { code?: string }).code;
      if (code === "STALE_REVISION") return { status: "stale_revision" };
      return { status: "unavailable" };
    }
  }
}
