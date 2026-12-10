import { z } from "zod";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";

const token = z.string().min(1).max(16384);
export const relativePath = z
  .string()
  .max(2048)
  .refine(
    (path) =>
      path === "" ||
      path
        .split("/")
        .every(
          (part) =>
            !!part &&
            part !== "." &&
            part !== ".." &&
            !part.startsWith(".") &&
            !part.includes("\0"),
        ),
    "Expected a visible relative path.",
  );
const extension = z.string().regex(/^[a-z0-9][a-z0-9_+-]{0,31}$/);
const label = z.string().trim().min(1).max(120);
export const watchSpec = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("drive"),
      label,
      root_id: token,
      path: relativePath.default(""),
      recursive: z.boolean().default(false),
      extensions: z.array(extension).max(64).default([]),
      exclude: z
        .array(relativePath.refine((p) => p.length > 0))
        .max(64)
        .default([]),
    })
    .strict(),
  z
    .object({
      source: z.literal("mail"),
      label,
      account_id: token,
      folder_id: token,
    })
    .strict(),
  z
    .object({
      source: z.literal("notes"),
      label,
      folder_id: token,
      note_id: token.optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal("contacts"),
      label,
      addressbook_id: token,
      contact_id: token.optional(),
      time_zone: z
        .string()
        .max(128)
        .refine((s) => {
          try {
            new Intl.DateTimeFormat("en", { timeZone: s });
            return true;
          } catch {
            return false;
          }
        }),
      local_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      lead_days: z.number().int().min(0).max(365),
    })
    .strict(),
]);
export type WatchSpec = z.infer<typeof watchSpec>;
export const watchArgs = z.object({ watch_id: z.uuid() }).strict();
export const mailArgs = watchArgs.extend({
  from: z.email().max(254).optional(),
});
export const fileArgs = watchArgs.extend({
  extensions: z.array(extension).min(1).max(64).optional(),
});
export const watchTopics = {
  "file.added": "drive",
  "file.updated": "drive",
  "file.ready": "drive",
  "mail.inbox_added": "mail",
  "note.added": "notes",
  "note.updated": "notes",
  "contact.birthday_upcoming": "contacts",
} as const;
export type WatchName = keyof typeof watchTopics;
export function isWatchName(s: string): s is WatchName {
  return Object.hasOwn(watchTopics, s);
}
export interface Sample {
  key: string;
  version: string;
  senders?: string[];
  guard?: string;
  digest?: string;
  mode?: number;
  identity?: string;
  local?: boolean;
  ready?: boolean;
  due?: number;
  until?: number;
  occurrence?: string;
}
export interface Snapshot {
  legacyScope?: string;
  entries: Sample[];
  complete: boolean;
  scope: string;
  coverage?: string;
}
export interface Resource extends Sample {
  ref: string;
  revision: string;
  lastLocalVersion?: string;
  sequence: number;
  changed: number;
  reason: "added" | "updated";
  announced: boolean;
}
export interface WatchRecord {
  id: string;
  version: string;
  spec: WatchSpec;
  paused: boolean;
  initialized: boolean;
  scope: string;
  resources: Resource[];
  checked: number;
  health: string;
}
export interface Fact {
  name: WatchName;
  item: Resource;
}
export interface WatchAdapter {
  authorized?(spec: WatchSpec, signal: AbortSignal): boolean;
  wake?(
    spec: WatchSpec,
    signal: AbortSignal,
    notify: () => void,
  ): (() => void) | undefined;
  supports(source: WatchSpec["source"]): boolean;
  observe(
    spec: WatchSpec,
    now: number,
    signal: AbortSignal,
    previous?: WatchRecord,
  ): Promise<Snapshot>;
  read(
    spec: WatchSpec,
    scope: string,
    item: Resource,
    content: boolean,
    signal: AbortSignal,
    probe?: boolean,
  ): Promise<{ status: string; [key: string]: unknown }>;
}
export function matchesFile(path: string, extensions: readonly string[]) {
  return (
    !extensions.length ||
    extensions.includes(extname(path).slice(1).toLowerCase())
  );
}
// A scan is a new independent sample. Database compare-and-swap discards overlapping scans.
function changedVersion(
  source: WatchSpec["source"],
  old: Resource,
  sample: Sample,
) {
  if (source === "drive") {
    // Materializing or evicting a known version changes availability.
    if (old.local !== sample.local)
      return !!(
        sample.local &&
        old.lastLocalVersion &&
        old.lastLocalVersion !== sample.version
      );
    // iCloud changes ctime when syncing metadata. A guard change alone is not a content revision.
    if (
      sample.local &&
      old.digest &&
      sample.digest &&
      old.digest !== sample.digest
    )
      return true;
  }
  return old.version !== sample.version;
}
export function reconcile(w: WatchRecord, snapshot: Snapshot, now: number) {
  const baseline =
    !w.initialized ||
    (w.checked > 0 && now - w.checked > 7 * 86400000) ||
    (w.spec.source === "mail" && w.health === "incomplete") ||
    (w.scope !== snapshot.scope && w.spec.source === "mail");
  if (
    w.scope &&
    w.scope !== snapshot.scope &&
    !(w.spec.source === "drive" && snapshot.legacyScope === w.scope) &&
    w.spec.source !== "mail"
  )
    throw Error("Watched scope changed identity.");
  const previous = baseline ? [] : w.resources;
  const byKey = new Map(previous.map((i) => [i.key, i]));
  const freshKeys = new Set(snapshot.entries.map((i) => i.key));
  if (freshKeys.size !== snapshot.entries.length)
    throw Error("Inconsistent source snapshot.");
  const byIdentity = new Map<string, Resource | null>();
  const identityCounts = new Map<string, number>();
  for (const i of snapshot.entries)
    if (i.identity)
      identityCounts.set(i.identity, (identityCounts.get(i.identity) ?? 0) + 1);
  for (const i of previous)
    if (i.identity && !freshKeys.has(i.key))
      byIdentity.set(i.identity, byIdentity.has(i.identity) ? null : i);
  const facts: Fact[] = [];
  const items: Resource[] = [];
  for (const sample of snapshot.entries) {
    const old =
      byKey.get(sample.key) ??
      (snapshot.complete &&
      sample.identity &&
      identityCounts.get(sample.identity) === 1
        ? byIdentity.get(sample.identity)
        : undefined);
    const change = !old || changedVersion(w.spec.source, old, sample);
    const item: Resource = {
      ...sample,
      ref: old?.ref ?? randomUUID(),
      revision: change ? randomUUID() : old.revision,
      sequence: (old?.sequence ?? 0) + (change ? 1 : 0),
      changed: change ? now : old.changed,
      reason: change ? (old ? "updated" : "added") : old.reason,
      announced: change
        ? baseline ||
          (w.spec.source === "notes" &&
            !old &&
            (!snapshot.complete || w.health === "incomplete"))
        : old.announced,
    };
    if (w.spec.source === "drive")
      item.lastLocalVersion = sample.local
        ? sample.version
        : old?.lastLocalVersion;
    items.push(item);
    if (baseline) continue;
    const source = w.spec.source;
    if (source === "drive") {
      if (change)
        facts.push({ name: old ? "file.updated" : "file.added", item });
      if (
        !change &&
        !item.announced &&
        item.ready &&
        old?.ready &&
        now - item.changed >= 2000
      ) {
        item.announced = true;
        facts.push({ name: "file.ready", item });
      }
      if (!item.ready || !old?.ready) item.changed = now;
    } else if (source === "mail") {
      if (!old) facts.push({ name: "mail.inbox_added", item });
    } else if (source === "notes") {
      if (!change && !item.announced && now - item.changed >= 2000) {
        item.announced = true;
        facts.push({
          name: item.reason === "added" ? "note.added" : "note.updated",
          item,
        });
      } else if (change && old && !old.announced) item.reason = old.reason;
    } else if (
      sample.due !== undefined &&
      sample.until !== undefined &&
      now >= sample.due &&
      now < sample.until &&
      old?.occurrence !== sample.occurrence
    ) {
      facts.push({ name: "contact.birthday_upcoming", item });
    }
    // Persist the last announced birthday separately from the upcoming candidate.
    if (source === "contacts")
      item.occurrence =
        facts.at(-1)?.item === item ? sample.occurrence : old?.occurrence;
  }
  if (w.spec.source === "contacts" && baseline)
    for (const item of items) if ((item.due ?? 0) > now) delete item.occurrence;
  if (!snapshot.complete) {
    const present = new Set(items.map((i) => i.ref));
    for (const old of previous) if (!present.has(old.ref)) items.push(old);
  }
  return { items, facts, baseline };
}
