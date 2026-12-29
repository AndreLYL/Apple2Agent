import { loadConfig } from "../core/config.js";
import { AppError, invalid } from "../core/errors.js";
import { healthQuery } from "../modules/health.js";
import { disable, enable, grantFor, releaseRoot } from "./access.js";
import { syncArchive } from "./index.js";
import { serveHealth, healthError } from "./server.js";
import { measures } from "./measures.js";
import { metrics } from "./types.js";

const help = `Apple2Agent Health · local only, initially off
  health catalog
  health enable --metrics steps,sleep [--analytics] [--root DIRECTORY] [--allow-mcp]
  health enable --metrics heart_rate,resting_heart_rate,sleep [--allow-mcp]
  health enable --metrics all [--allow-mcp]
  health metrics|timeseries|statistics|compare|correlation JSON
  health sync
  health status [JSON]
  health daily|trends|sleep|workouts JSON
  health serve
  health disable
  health release-root --root DIRECTORY

Original metrics: ${metrics.join(", ")}
Use catalog to list all names. "all" includes sensitive event counts and summaries.
An expanded selection or --analytics enables detailed statistical tools, including
hourly summaries. Existing five-metric grants do not expand automatically.
Enable permits local validation of mixed archive files, indexing only the
selected metrics. --allow-mcp additionally allows health serve to share selected
summaries and coverage with a connected stdio client, possibly a cloud AI.
Changing scope clears the prior index. Disable revokes access and removes
the local health index. The original archive is never written or deleted.
A previous custom folder stays blocked in Drive until you release-root.
Releasing restores any ordinary Drive grants that cover it.
See docs/health-archive.md for limits, grant scope, and examples.`;

function options(args: string[]) {
  let root: string | undefined,
    allowed: string[] | undefined,
    analytics = false,
    mcp = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--analytics" && !analytics) {
      analytics = true;
      continue;
    }
    if (key === "--allow-mcp" && !mcp) {
      mcp = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--"))
      invalid("Missing health option value.");
    if (key === "--metrics" && !allowed) allowed = value.split(",");
    else if (key === "--root" && !root) root = value;
    else invalid("Invalid or repeated health option.");
  }
  if (!allowed) invalid("Explicitly select --metrics. See health --help.");
  return { root, allowed, mcp, analytics };
}

function output(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

export async function healthCommand(dir: string, [command, ...args]: string[]) {
  try {
    if (!command || command === "--help") {
      console.log(help);
      return;
    }
    if (command === "catalog" && !args.length)
      return output([...measures.values()]);
    if (command === "release-root") {
      if (args.length !== 2 || args[0] !== "--root" || !args[1])
        invalid("Specify one former folder with --root.");
      releaseRoot(dir, args[1]);
      return output({
        drive_block_removed: true,
        original_archive_unchanged: true,
      });
    }
    if (command === "enable") {
      const conf = await loadConfig(dir);
      const grant = enable(dir, options(args), conf?.hub?.drive_roots);
      return output({
        enabled: true,
        metrics: grant.analytics ?? grant.allowed,
        analytics: !!grant.analytics,
        local_mcp: grant.mcp,
        next: grant.mcp
          ? "Run health sync or connect health serve with an authorized client."
          : "Run health sync, then health status.",
      });
    }
    if (["disable", "sync", "serve"].includes(command) && args.length)
      invalid("Unexpected health option.");
    if (command === "disable") {
      disable(dir);
      return output({ enabled: false });
    }
    const grant = grantFor(dir);
    if (!grant) {
      if (command === "status" && !args.length)
        return output({ enabled: false });
      throw new AppError(
        "NOT_CONFIGURED",
        "Local Health Archive access is off.",
        "See apple2agent health --help.",
      );
    }
    if (command === "serve") return await serveHealth(dir, grant);
    if (command === "sync") return output(await syncArchive(dir, grant));
    if (
      ![
        "status",
        "daily",
        "trends",
        "sleep",
        "workouts",
        "metrics",
        "timeseries",
        "statistics",
        "compare",
        "correlation",
      ].includes(command) ||
      args.length > 1
    )
      invalid("See health --help.");
    let input: unknown;
    try {
      input = JSON.parse(args[0] ?? "{}");
    } catch {
      invalid("Provide a single JSON object.");
    }
    return output({
      enabled: true,
      local_mcp: grant.mcp,
      ...healthQuery(dir, grant, "health_" + command, input),
    });
  } catch (e) {
    throw healthError(e);
  }
}
