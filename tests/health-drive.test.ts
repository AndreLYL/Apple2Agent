import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
  readFile,
  realpath,
  lstat,
  chmod,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixtures.js";
import { DriveModule } from "../src/modules/drive.js";
import { AppleWatchSources } from "../src/events/watch-sources.js";
import { watchSpec } from "../src/events/watches.js";
import {
  defaultRoot,
  enable,
  disable,
  protectedPaths,
  releaseRoot,
} from "../src/health/access.js";
import { overlapsHealth } from "../src/health/overlap.js";

async function sandbox(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "a2a-drive-health-"));
  const oldHome = process.env.HOME;
  process.env.HOME = base;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(base, { recursive: true, force: true });
  });
  return base;
}

test("Health overlap checks roots in both directions, including aliases and unavailable suffixes", async (t) => {
  const base = await sandbox(t);
  const hidden = join(base, "Café", "Health");
  const alias = join(base, "alias");
  await mkdir(dirname(hidden));
  await symlink(dirname(hidden), alias);
  for (const root of [
    hidden,
    base,
    join(hidden, "year"),
    join(base, "Cafe\u0301", "health"),
    join(alias, "Health", "year"),
  ])
    assert.equal(overlapsHealth(root, [hidden]), true);
  assert.equal(
    overlapsHealth(join(base, "Café", "Healthier"), [hidden]),
    false,
  );
  assert.equal(overlapsHealth(join(base, "Café", "public"), [hidden]), false);
});

test("Drive roots, reads, search, writes and existing watch references cannot expose the Health archive or index", async (t) => {
  const base = await sandbox(t);
  const dir = join(base, "app");
  const f = fixture();
  t.after(() => f.operations.close());
  const archive = defaultRoot();
  assert.ok(archive.startsWith(base + "/"));
  const sibling = join(dirname(dirname(archive)), "com~apple~CloudDocs");
  const roots = [
    archive,
    dirname(archive),
    join(archive, "2026"),
    dir,
    join(dir, "health"),
  ];
  await mkdir(sibling, { recursive: true });
  f.ctx.grants = { drive_roots: [...roots, sibling] };
  const native = {
    async call<T>(): Promise<T> {
      assert.fail("must not invoke native helper");
    },
  };
  const drive = new DriveModule(f.cfg, native, f.refs, {} as any, dir);
  const events = new AppleWatchSources(
    {
      context: () => f.ctx,
      enabledModules: ["drive"],
    } as any,
    f.refs,
    native,
    {} as any,
    dir,
  );
  const run = (name: string, args: unknown) => {
    const tool = drive.tools[name]!;
    return tool.run(f.ctx, tool.schema.parse(args));
  };
  const visible = await run("drive_list_roots", {});
  assert.deepEqual(
    visible.roots.map((r: any) => r.name),
    ["com~apple~CloudDocs"],
  );
  assert.equal((await drive.status(f.ctx)).root_count, 1);
  for (const root of roots) {
    const root_id = f.refs.encode("drive-root", { path: root });
    for (const [name, args] of [
      ["drive_read_file", { path: "one.json" }],
      ["drive_get_file", { path: "one.json" }],
      ["drive_list_folder", {}],
      ["drive_search_files", { query: "json" }],
      ["drive_search_content", { query: "steps" }],
      [
        "drive_write_file",
        { path: "one.json", text: "{}", request_id: randomUUID() },
      ],
    ] as const) {
      await assert.rejects(run(name, { root_id, ...args }), {
        code: "PERMISSION_DENIED",
      });
    }
    const spec = watchSpec.parse({ source: "drive", label: "old", root_id });
    assert.equal(events.authorized(spec, f.ctx.signal), false);
    await assert.rejects(events.observe(spec, Date.now(), f.ctx.signal), {
      code: "PERMISSION_DENIED",
    });
    const response = await events.read(spec, "", {} as any, true, f.ctx.signal);
    assert.equal(response.status, "unavailable");
  }
});

test("Custom Health grants reject overlapping Drive roots and update the guard on a running server", async (t) => {
  const base = await sandbox(t);
  const dir = join(base, "app");
  const custom = join(base, "custom");
  const root = join(custom, "data");
  const alias = join(base, "alias");
  await mkdir(root, { recursive: true });
  await symlink(custom, alias);
  const input = { root, allowed: ["steps" as const], mcp: false };
  assert.throws(() => enable(dir, input, [custom]), { code: "INVALID_INPUT" });
  assert.throws(() => enable(dir, input, [join(alias, "data", "2026")]), {
    code: "INVALID_INPUT",
  });

  const f = fixture();
  t.after(() => f.operations.close());
  f.ctx.grants = { drive_roots: [custom, join(alias, "data")] };
  const drive = new DriveModule(f.cfg, {} as any, f.refs, {} as any, dir);
  const root_id = f.refs.encode("drive-root", { path: custom });
  const spec = watchSpec.parse({ source: "drive", label: "old", root_id });
  const events = new AppleWatchSources(
    {
      context: () => f.ctx,
      enabledModules: ["drive"],
    } as any,
    f.refs,
    {} as any,
    {} as any,
    dir,
  );
  assert.equal((await drive.status(f.ctx)).root_count, 2);
  assert.ok(events.authorized(spec, f.ctx.signal));

  // Simulate a stale Drive grant from a different configuration snapshot.
  enable(dir, input);
  assert.equal((await drive.status(f.ctx)).root_count, 0);
  assert.equal(events.authorized(spec, f.ctx.signal), false);
  await assert.rejects(
    drive.tools.drive_get_file!.run(f.ctx, {
      root_id,
      path: "data/document.json",
    }),
    { code: "PERMISSION_DENIED" },
  );

  const second = join(base, "second");
  await mkdir(second);
  const file = join(dir, "health", "reserved.json");
  enable(dir, { ...input, root: second });
  assert.equal(events.authorized(spec, f.ctx.signal), false);
  assert.equal((await drive.status(f.ctx)).root_count, 0);
  assert.throws(() => releaseRoot(dir, second), { code: "INVALID_INPUT" });
  disable(dir);
  assert.equal(events.authorized(spec, f.ctx.signal), false);
  assert.equal((await drive.status(f.ctx)).root_count, 0);
  await assert.rejects(
    drive.tools.drive_get_file!.run(f.ctx, {
      root_id,
      path: "data/document.json",
    }),
    { code: "PERMISSION_DENIED" },
  );
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [
    await realpath(root),
    await realpath(second),
  ]);
  assert.throws(() => releaseRoot(dir, custom), { code: "INVALID_INPUT" });
  assert.throws(() => releaseRoot(dir, "custom/data"), {
    code: "INVALID_INPUT",
  });
  releaseRoot(dir, root);
  assert.ok(events.authorized(spec, f.ctx.signal));
  assert.equal((await drive.status(f.ctx)).root_count, 2);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [
    await realpath(second),
  ]);
  releaseRoot(dir, second);
  await assert.rejects(lstat(file), { code: "ENOENT" });

  enable(dir, input);
  await writeFile(join(dir, "health", "grant.json"), "invalid");
  await assert.rejects(drive.tools.drive_list_roots!.run(f.ctx, {}), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(events.authorized(spec, f.ctx.signal), false);
});

test("Default Health archive protection survives disable without storing a path", async (t) => {
  const base = await sandbox(t);
  const dir = join(base, "app");
  const root = defaultRoot();
  assert.ok(root.startsWith(base + "/"));
  await mkdir(root, { recursive: true });
  enable(dir, { allowed: ["sleep"], mcp: false });
  disable(dir);
  assert.ok(protectedPaths(dir).includes(root));
  assert.throws(() => releaseRoot(dir, root), { code: "INVALID_INPUT" });
  await assert.rejects(lstat(join(dir, "health", "reserved.json")), {
    code: "ENOENT",
  });
});

test("Damaged or public Drive exclusions fail closed even after disabling Health", async (t) => {
  const base = await sandbox(t);
  const dir = join(base, "app");
  const root = join(base, "custom");
  await mkdir(root);
  enable(dir, { root, allowed: ["sleep"], mcp: false });
  const file = join(dir, "health", "reserved.json");
  await chmod(file, 0o644);
  assert.throws(() => protectedPaths(dir), { code: "PERMISSION_DENIED" });
  await chmod(file, 0o600);
  await writeFile(file, "[]");
  assert.throws(() => protectedPaths(dir), { code: "PERMISSION_DENIED" });
  await writeFile(file, JSON.stringify(["not-a-path"]));
  disable(dir);
  assert.throws(() => protectedPaths(dir), { code: "PERMISSION_DENIED" });
  assert.throws(() => releaseRoot(dir, root), { code: "PERMISSION_DENIED" });
});
