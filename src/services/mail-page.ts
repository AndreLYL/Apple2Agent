import type { SearchObject } from "imapflow";
import type {
  MailAdapter,
  MailSummary,
  SearchReader,
} from "../adapters/imap.js";
import type { AccessContext } from "../core/context.js";
import { AppError, safeError } from "../core/errors.js";
import { hash, References } from "../core/references.js";

type Position = { high: number; fingerprint: string; offset: number };
type Cursor = { query: string; boxes: Position[]; expires: number };
type Window = {
  position: Position;
  uids: number[];
  folder: string;
  validity: string;
  rows: MailSummary[];
  used: number;
};

function stale(): never {
  throw new AppError(
    "STALE_REFERENCE",
    "Mail search or mailbox membership changed.",
    "Repeat mail_search_messages without the cursor.",
  );
}

function readError(ctx: AccessContext, cause: unknown) {
  const error = safeError(ctx.signal.aborted ? ctx.signal.reason : cause);
  if (error.code === "TIMEOUT")
    return new AppError(
      "TIMEOUT",
      "Mail search exceeded its deadline.",
      "Retry the same page with a smaller limit or select fewer folders.",
      true,
    );
  if (error.code === "AUTH_FAILED")
    return new AppError(
      "AUTH_FAILED",
      "The selected mail server rejected authentication.",
      "Check the selected account's provider credentials.",
    );
  return error;
}

// Fetch only this window. A missing UID must never move the cursor past a hole.
async function fetchWindow(
  ctx: AccessContext,
  imap: SearchReader,
  folder: string,
  validity: string,
  wanted: number[],
) {
  const rows = new Map<number, MailSummary>();
  let unexpected = false;
  const load = async (batch: number[]) => {
    const expected = new Set(batch);
    const result = await imap.summaries(ctx, folder, validity, batch);
    for (const row of result) {
      const ref = row.ref;
      if (
        ref.folder !== folder ||
        ref.uidvalidity !== validity ||
        !expected.delete(ref.uid)
      ) {
        unexpected = true;
        continue;
      }
      rows.set(ref.uid, row);
    }
  };
  for (let i = 0; i < wanted.length; i += 100) {
    const batch = wanted.slice(i, i + 100);
    await load(batch);
    const missing = batch.filter((uid) => !rows.has(uid));
    if (missing.length) await load(missing);
  }
  if (rows.size !== wanted.length)
    throw new AppError(
      "INCOMPLETE_DATA",
      "The server did not return every requested message summary.",
      "Retry this page. If the mailbox changed, start a fresh search.",
      true,
    );
  return { rows: wanted.map((uid) => rows.get(uid)!), unexpected };
}

export async function mailPage(
  ctx: AccessContext,
  imap: MailAdapter,
  refs: References,
  account: string,
  folders: string[],
  query: SearchObject,
  limit: number,
  cursor?: string,
) {
  const selection = [...new Set(folders)];
  const identity = hash({ account, selection, query });
  const previous = cursor
    ? refs.decode<Cursor>("mail-page", cursor)
    : undefined;
  if (
    previous &&
    (previous.expires < Date.now() || previous.query !== identity)
  )
    stale();
  const page = async (reader: SearchReader) => {
    let readable = selection;
    if (selection.some((path) => path !== "INBOX")) {
      const listed = new Map(
        (await reader.folders(ctx)).map((f) => [f.path, f.selectable]),
      );
      readable = selection.filter((path) => {
        if (!listed.has(path))
          throw new AppError(
            "NOT_FOUND",
            "A selected mail folder no longer exists.",
            "Refresh mail_list_folders and select a current folder.",
          );
        return listed.get(path);
      });
    }
    if (!readable.length)
      throw new AppError(
        "FOLDER_NOT_SELECTABLE",
        "Select a mailbox, not an empty selection or grouping folder.",
        "Choose selectable folders returned by mail_list_folders.",
      );
    if (previous && previous.boxes.length !== readable.length) stale();
    const warnings: string[] = [];
    const open = async (folder: string, index: number): Promise<Window> => {
      const old = previous?.boxes[index];
      const found = await reader.search(ctx, folder, query);
      if (!found.uidvalidity || found.uidvalidity === "0") stale();
      // Ignore later arrivals, but reject deletions, re-filtering or a mailbox reset.
      const uids = [...new Set(found.uids)]
        .filter((uid) => !old || uid <= old.high)
        .sort((a, b) => b - a);
      const fingerprint = hash([folder, found.uidvalidity, uids]);
      if (old && (old.fingerprint !== fingerprint || old.offset > uids.length))
        stale();
      const position = old ?? { high: uids[0] ?? 0, fingerprint, offset: 0 };
      return {
        position,
        folder,
        validity: found.uidvalidity,
        uids,
        rows: [],
        used: 0,
      };
    };
    const boxes: Window[] = [];
    async function fill(box: Window, n: number) {
      const start = box.position.offset + box.used;
      if (start >= box.uids.length) return;
      const { rows, unexpected } = await fetchWindow(
        ctx,
        reader,
        box.folder,
        box.validity,
        box.uids.slice(start, start + n),
      );
      if (unexpected)
        warnings.push("Unexpected or duplicate server results were discarded.");
      box.rows.push(...rows);
    }
    // One head per mailbox suffices to choose the first result. Only expand the
    // mailbox that just won the merge, up to the remaining page budget.
    for (const [index, folder] of readable.entries()) {
      const box = await open(folder, index);
      await fill(box, readable.length === 1 ? limit : 1);
      boxes.push(box);
    }
    // UIDs are local to a mailbox. Merge the next available heads by date,
    // advancing only the folders whose messages actually left this page.
    const messages: MailSummary[] = [];
    while (messages.length < limit) {
      let chosen: Window | undefined;
      for (const box of boxes) {
        const head = box.rows[box.used];
        if (
          head &&
          (!chosen ||
            (head.date ?? "") > (chosen.rows[chosen.used]!.date ?? ""))
        )
          chosen = box;
      }
      if (!chosen) break;
      messages.push(chosen.rows[chosen.used++]!);
      if (chosen.used === chosen.rows.length && messages.length < limit)
        await fill(chosen, limit - messages.length);
    }
    for (const box of boxes) box.position.offset += box.used;
    const more = boxes.some((box) => box.position.offset < box.uids.length);
    const next_cursor = more
      ? refs.encode("mail-page", {
          query: identity,
          boxes: boxes.map((b) => b.position),
          expires: Date.now() + 900000,
        } satisfies Cursor)
      : null;
    return {
      messages,
      next_cursor,
      complete: !more && !warnings.length,
      warnings,
      result_scope: "selected_server_folders",
      order: "uid_desc_per_folder",
      skipped_groups: selection.length - readable.length,
      scanned_candidates: boxes.reduce((n, b) => n + b.uids.length, 0),
    };
  };
  try {
    return await (imap.searchSession
      ? imap.searchSession(ctx, page)
      : page(imap));
  } catch (error) {
    throw readError(ctx, error);
  }
}
