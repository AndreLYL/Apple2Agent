import { defaultDirectory } from "../core/config.js";
import { grantFor } from "./access.js";
import { syncArchive } from "./index.js";

// One scan per child. Bind it to the precise grant captured by the MCP
// connection, even if a different grant is enabled before the child starts.
const dir = defaultDirectory();
const stop = new AbortController();
process.once("disconnect", () => stop.abort());
try {
  const grant = grantFor(dir);
  if (grant?.mcp && grant.id === process.argv[2] && process.connected) {
    await syncArchive(dir, grant, stop.signal);
  }
} catch {
  process.exitCode = 1; // Never forward native errors, paths or sample contents.
} finally {
  if (process.connected) process.disconnect();
}
