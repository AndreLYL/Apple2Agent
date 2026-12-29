import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

// A grant can predate iCloud creating the archive or the first local index.
// Resolve the existing prefix, including links in ancestors of the grant.
export function canonical(path: string) {
  let prefix = path;
  const suffix: string[] = [];
  while (true) {
    try {
      return join(realpathSync.native(prefix), ...suffix);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        prefix === dirname(prefix)
      )
        throw error;
      suffix.unshift(basename(prefix));
      prefix = dirname(prefix);
    }
  }
}

function folded(path: string) {
  // APFS often compares names without regard to case or Unicode composition.
  const name = resolve(path).normalize("NFC").toLowerCase();
  return name.replace(/^\/system\/volumes\/data(?=\/|$)/, "") || sep;
}

function intersects(a: string, b: string) {
  return (
    a === sep ||
    b === sep ||
    (a + sep).startsWith(b + sep) ||
    (b + sep).startsWith(a + sep)
  );
}

export function overlapsHealth(
  root: string,
  protectedPaths: readonly string[],
): boolean {
  try {
    if (!isAbsolute(root) || root.split(sep).includes("..")) return true;
    const raw = folded(root);
    if (protectedPaths.some((p) => intersects(raw, folded(p)))) return true;
    const real = folded(canonical(root));
    return protectedPaths.some((p) => intersects(real, folded(canonical(p))));
  } catch {
    // Broken symlink chains and inaccessible directories cannot establish separation.
    return true;
  }
}
