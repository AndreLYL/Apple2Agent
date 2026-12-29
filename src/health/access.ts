import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  rmdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, invalid } from "../core/errors.js";
import { openDatabase } from "../core/sqlite.js";
import { overlapsHealth } from "./overlap.js";
import { readReserved, releaseCandidate, saveReserved } from "./reserved.js";
import { measureIds } from "./measures.js";
import { metrics } from "./types.js";

export const defaultRoot = () =>
  join(
    homedir(),
    "Library",
    "Mobile Documents",
    "iCloud~com~andrelyl~HealthArchive",
    "Documents",
  );
const home = (dir: string) => join(dir, "health");
const file = (dir: string) => join(home(dir), "grant.json");
const reserved = (dir: string) => join(home(dir), "reserved.json");
const schema = z
  .object({
    version: z.literal(1),
    id: z.uuid(),
    root: z.string().refine(isAbsolute),
    identity: z.string(),
    allowed: z.array(z.enum(metrics)).max(metrics.length),
    analytics: z
      .array(z.enum(measureIds))
      .min(1)
      .max(measureIds.length)
      .optional(),
    mcp: z.boolean(),
  })
  .strict()
  .refine((v) =>
    v.analytics
      ? metrics.every((k) => v.analytics!.includes(k) === v.allowed.includes(k))
      : v.allowed.length > 0,
  );
export type Grant = z.infer<typeof schema>;

function blocked(): never {
  throw new AppError(
    "PERMISSION_DENIED",
    "Health access is disabled or has changed.",
    "Check apple2agent health status locally. Reconnect after changing access.",
  );
}

function checkPrivate(path: string, directory = false) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (
    (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    blocked();
  return true;
}

export function grantFor(dir: string): Grant | undefined {
  try {
    if (!checkPrivate(home(dir), true) || !checkPrivate(file(dir))) return;
    return schema.parse(JSON.parse(readFileSync(file(dir), "utf8")));
  } catch {
    blocked();
  }
}

function retained(dir: string) {
  const path = reserved(dir);
  return checkPrivate(path) ? readReserved(path) : [];
}

export function protectedPaths(dir: string): string[] {
  const root = grantFor(dir)?.root;
  const paths = new Set([defaultRoot(), resolve(home(dir)), ...retained(dir)]);
  if (root) paths.add(root);
  return [...paths];
}

export function current(dir: string, grant: Grant) {
  if (JSON.stringify(grantFor(dir)) !== JSON.stringify(grant)) blocked();
}

function identity(root: string) {
  const info = lstatSync(root, { bigint: true });
  if (!info.isDirectory() || realpathSync(root) !== root) blocked();
  return String(info.dev) + ":" + String(info.ino);
}

export function sourceReady(grant: Grant) {
  try {
    return identity(grant.root) === grant.identity;
  } catch {
    return false;
  }
}

const databaseSuffixes = [
  "",
  "-wal",
  "-shm",
  "-journal",
  ".lock",
  ".lock-wal",
  ".lock-shm",
  ".lock-journal",
];

export function indexPath(dir: string, grant: Grant) {
  current(dir, grant);
  const path = join(home(dir), grant.id);
  if (!checkPrivate(path, true)) blocked();
  const db = join(path, "index.sqlite");
  for (const suffix of databaseSuffixes) checkPrivate(db + suffix);
  return db;
}

// Serialize local grant changes. Workers only use the immutable, per-grant
// directory and cannot recreate it after revocation.
function change<T>(dir: string, fn: () => T): T {
  mkdirSync(home(dir), { recursive: true, mode: 0o700 });
  if (!checkPrivate(home(dir), true)) blocked();
  const path = join(home(dir), "control.sqlite");
  checkPrivate(path);
  const db = openDatabase(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = fn();
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function purge(dir: string, keep?: string) {
  for (const name of readdirSync(home(dir))) {
    if (name === keep || !z.uuid().safeParse(name).success) continue;
    const cache = join(home(dir), name);
    if (!checkPrivate(cache, true)) continue;
    for (const ext of databaseSuffixes) {
      try {
        unlinkSync(join(cache, "index.sqlite" + ext));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    rmdirSync(cache);
  }
}

export function enable(
  dir: string,
  options: {
    root?: string;
    allowed: string[];
    mcp: boolean;
    analytics?: boolean;
  },
  driveRoots: string[] = [],
): Grant {
  const all = options.allowed.length === 1 && options.allowed[0] === "all";
  const requested = all ? measureIds : [...new Set(options.allowed)];
  const legacy = metrics.filter((k) => requested.includes(k));
  const expanded = options.analytics || requested.length !== legacy.length;
  if (!requested.length || requested.some((m) => !measureIds.includes(m)))
    invalid("Select one or more supported health metrics.");
  let root: string, key: string;
  try {
    const path = resolve(options.root ?? defaultRoot());
    if (!lstatSync(path).isDirectory()) blocked();
    root = realpathSync(path);
    key = identity(root);
  } catch {
    throw new AppError(
      "NOT_CONFIGURED",
      "The Health Archive folder is not available.",
      "Check iCloud Drive on this Mac or specify an existing local archive folder.",
    );
  }
  if (
    overlapsHealth(root, [resolve(dir)]) ||
    driveRoots.some((r) => overlapsHealth(r, [root, resolve(home(dir))]))
  )
    invalid(
      "Health and Apple2Agent storage must be separate from each other and from Drive grants.",
    );
  return change(dir, () => {
    const grant = schema.parse({
      version: 1,
      id: randomUUID(),
      root,
      identity: key,
      allowed: legacy.sort(),
      analytics: expanded ? [...requested].sort() : undefined,
      mcp: options.mcp,
    });
    const old = grantFor(dir);
    if (options.root && resolve(options.root) !== defaultRoot()) {
      const paths = retained(dir);
      if (!paths.includes(root)) saveReserved(reserved(dir), [...paths, root]);
    }
    if (old && JSON.stringify({ ...grant, id: old.id }) === JSON.stringify(old))
      return old;
    mkdirSync(join(home(dir), grant.id), { mode: 0o700 });
    const tmp = file(dir) + "." + grant.id;
    writeFileSync(tmp, JSON.stringify(grant), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file(dir));
    purge(dir, grant.id);
    return grant;
  });
}

export function disable(dir: string) {
  change(dir, () => {
    try {
      unlinkSync(file(dir));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    purge(dir);
  });
}

// Local-only, explicit opt-in to restore an inactive path to existing Drive grants.
export function releaseRoot(dir: string, path: string) {
  change(dir, () => {
    const paths = retained(dir);
    const root = releaseCandidate(paths, path);
    const active = grantFor(dir)?.root;
    if (active && overlapsHealth(root, [active]))
      invalid(
        "Disable the active Health archive before releasing this folder.",
      );
    saveReserved(
      reserved(dir),
      paths.filter((p) => p !== root),
    );
  });
}
