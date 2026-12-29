import { requireGrant, type AccessContext } from "../core/context.js";
import { AppError } from "../core/errors.js";
import { protectedPaths } from "./access.js";
import { overlapsHealth } from "./overlap.js";

// A root grants recursive listing, search, mutations and watch access. Reject the
// whole overlapping grant, including signed references issued before Health setup.
export function visibleDriveRoots(ctx: AccessContext, directory: string) {
  const roots = ctx.grants?.drive_roots ?? [];
  if (!roots.length) return [];
  const reserved = protectedPaths(directory);
  return roots.filter((root) => !overlapsHealth(root, reserved));
}

export function requireDriveRoot(
  ctx: AccessContext,
  directory: string,
  root: string,
) {
  requireGrant(ctx, "drive_roots", root);
  if (overlapsHealth(root, protectedPaths(directory)))
    throw new AppError(
      "PERMISSION_DENIED",
      "This Drive root overlaps a reserved directory or cannot be verified.",
      "Choose a separate Drive folder in local setup.",
    );
}
