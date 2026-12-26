import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { AppError, invalid } from "../core/errors.js";
import { canonical } from "./overlap.js";

// Paths only. Revoking Health access must never turn surviving exports into
// ordinary Drive files. All writes run under the grant-change lock.
const roots = z
  .array(
    z
      .string()
      .refine((p) => isAbsolute(p) && resolve(p) === p && !p.includes("\0")),
  )
  .min(1);

export function readReserved(path: string): string[] {
  try {
    return roots.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new AppError(
      "PERMISSION_DENIED",
      "Drive exclusions cannot be verified.",
      "Check the local Health folder protections before using Drive.",
    );
  }
}

export function saveReserved(path: string, next: string[]) {
  if (!next.length) {
    unlinkSync(path);
    return;
  }
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(roots.parse(next)), {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(tmp, path);
}

export function releaseCandidate(paths: string[], path: string): string {
  if (!isAbsolute(path) || path.split("/").includes(".."))
    invalid("Specify the absolute path of one previously protected folder.");
  // Prefer the literal path if a folder was moved or replaced with a link.
  const root = paths.includes(resolve(path)) ? resolve(path) : canonical(path);
  if (!paths.includes(root))
    invalid("Choose one previously protected custom archive folder.");
  return root;
}
