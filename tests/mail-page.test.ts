import test from "node:test";
import assert from "node:assert/strict";
import type { AccessContext } from "../src/core/context.js";
import type { MailAdapter } from "../src/adapters/imap.js";
import { AppError } from "../src/core/errors.js";
import { References } from "../src/core/references.js";
import { mailPage } from "../src/services/mail-page.js";
import { config } from "./fixtures.js";

function fixture(n = 2507) {
  const cfg = config(),
    refs = new References(cfg, cfg.ref_key);
  const ctx = { signal: new AbortController().signal } as AccessContext;
  const ids: Record<string, number[]> = {
    INBOX: Array.from({ length: n }, (_, i) => n - i),
    Sent: [3, 2, 1],
    Empty: [],
  };
  const fetches: number[][] = [];
  const imap: MailAdapter = {
    folders: async () =>
      [...Object.keys(ids), "Group"].map((path) => ({
        path,
        name: path,
        selectable: path !== "Group",
      })),
    search: async (_, folder) => ({
      uidvalidity: "23",
      uids: ids[folder]!.slice(),
    }),
    summaries: async (_, folder, uidvalidity, uids) => {
      fetches.push(uids);
      return uids
        .slice()
        .reverse()
        .map((uid) => ({
          ref: { folder, uidvalidity, uid },
          date: new Date(
            1000 * (uid * 2 + (folder === "Sent" ? 1 : 0)),
          ).toISOString(),
          from: [],
          to: [],
          subject: "fixture",
          unread: true,
        }));
    },
    async read() {
      throw Error();
    },
    async append() {
      throw Error();
    },
    async find() {
      throw Error();
    },
  };
  const page = (limit: number, cursor?: string, folders = ["INBOX"]) =>
    mailPage(ctx, imap, refs, "account", folders, { all: true }, limit, cursor);
  return { page, imap, ids, fetches, ctx, refs };
}

test("the first ten load ten envelopes and all historical pages survive new arrivals", async () => {
  const { page, ids, fetches } = fixture();
  const before = ids.INBOX!.slice();
  let r = await page(10);
  assert.equal(r.scanned_candidates, before.length);
  assert.deepEqual(fetches, [before.slice(0, 10)]);
  assert.equal(r.complete, false);
  const seen = r.messages.map((m) => m.ref.uid);
  ids.INBOX!.unshift(3000);
  while (r.next_cursor) {
    r = await page(100, r.next_cursor);
    seen.push(...r.messages.map((m) => m.ref.uid));
  }
  assert.equal(r.complete, true);
  assert.deepEqual(seen, before);
  assert.deepEqual(fetches.flat(), before);
  assert.ok(fetches.every((batch) => batch.length <= 100));
});

test("a cursor cannot cross grant, query, folder, expiry or mailbox boundaries", async () => {
  const { page, imap, ids, ctx, refs } = fixture();
  const cursor = (await page(2)).next_cursor!;
  const stale = { code: "STALE_REFERENCE" };
  await assert.rejects(page(1, cursor, ["Sent"]), stale);
  await assert.rejects(
    mailPage(ctx, imap, refs, "other", ["INBOX"], { all: true }, 2, cursor),
    stale,
  );
  await assert.rejects(
    mailPage(
      ctx,
      imap,
      refs,
      "account",
      ["INBOX"],
      { subject: "new" },
      2,
      cursor,
    ),
    stale,
  );
  const expired = refs.encode("mail-page", {
    ...refs.decode<any>("mail-page", cursor),
    expires: 0,
  });
  await assert.rejects(page(1, expired), stale);
  const orig = imap.search;
  imap.search = async (...args) => ({
    ...(await orig(...args)),
    uidvalidity: "24",
  });
  await assert.rejects(page(1, cursor), stale);
  imap.search = orig;
  ids.INBOX!.pop();
  await assert.rejects(page(1, cursor), stale);
});

test("merge per-folder UID streams without consuming lookahead or searching groups twice", async () => {
  const { page } = fixture(4),
    folders = ["INBOX", "Group", "Sent", "Empty", "Sent"];
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const r = await page(2, cursor, folders);
    assert.equal(r.skipped_groups, 1);
    assert.equal(r.scanned_candidates, 7);
    assert.equal(r.warnings.length, 0);
    keys.push(...r.messages.map((m) => m.ref.folder + m.ref.uid));
    cursor = r.next_cursor ?? undefined;
  } while (cursor);
  assert.deepEqual(keys, [
    "INBOX4",
    "Sent3",
    "INBOX3",
    "Sent2",
    "INBOX2",
    "Sent1",
    "INBOX1",
  ]);
  await assert.rejects(page(1, undefined, ["Group"]), {
    code: "FOLDER_NOT_SELECTABLE",
  });
  await assert.rejects(page(1, undefined, ["Gone"]), { code: "NOT_FOUND" });
  assert.equal((await page(2, undefined, ["Empty"])).complete, true);
});

test("retry only missing UIDs, never report a hole as a successful empty page", async () => {
  const { page, imap, fetches } = fixture(4);
  const real = imap.summaries;
  imap.summaries = async (...args) =>
    (await real(...args)).slice(fetches.length === 1 ? 1 : 0);
  const result = await page(2);
  assert.deepEqual(
    result.messages.map((m) => m.ref.uid),
    [4, 3],
  );
  assert.deepEqual(fetches, [[4, 3], [3]]);
  imap.summaries = async () => [];
  await assert.rejects(page(2, result.next_cursor!), {
    code: "INCOMPLETE_DATA",
  });
  imap.summaries = real;
  assert.deepEqual(
    (await page(2, result.next_cursor!)).messages.map((m) => m.ref.uid),
    [2, 1],
  );
});

test("permission, auth, deadline and transport errors retain actionable codes", async () => {
  const { imap, page, ctx } = fixture();
  for (const code of [
    "PERMISSION_DENIED",
    "AUTH_FAILED",
    "NETWORK_ERROR",
    "TIMEOUT",
  ]) {
    imap.search = async () => {
      throw new AppError(code, "failed");
    };
    await assert.rejects(page(1), { code });
  }
  ctx.signal = AbortSignal.abort(new DOMException("timeout", "TimeoutError"));
  await assert.rejects(page(1), { code: "TIMEOUT", retryable: true });
});
