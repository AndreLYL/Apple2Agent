import type { ImapFlow } from "imapflow";
import { simpleParser, type Attachment, type ParsedMail } from "mailparser";
import { IMAPAdapter, parseMessage, summary, type MailRef } from "./imap.js";
import type { AccessContext } from "../core/context.js";
import { AppError } from "../core/errors.js";
import { hash } from "../core/references.js";

const maxSourceBytes = 8 * 1024 * 1024;
export function selectAttachment(parsed: ParsedMail, index: number) {
  const item = parsed.attachments[index];
  if (!item)
    throw new AppError("NOT_FOUND", "Attachment index is unavailable.");
  if (item.content.length > 4 * 1024 * 1024)
    throw new AppError("CONTENT_TOO_LARGE", "Attachment exceeds 4 MiB.");
  return item;
}

// Some servers report a different RFC822.SIZE for intact multipart mail.
// Recover only the requested attachment, never a revision of the message.
async function verifyPart(
  client: ImapFlow,
  uid: number,
  source: Buffer,
  parsed: ParsedMail,
  item: Attachment,
) {
  const type = parsed.headers.get("content-type");
  const boundary =
    typeof type === "object" &&
    "params" in type &&
    "boundary" in type.params &&
    typeof type.value === "string" &&
    /^multipart\//i.test(type.value)
      ? type.params.boundary
      : undefined;
  const key = item.partId;
  const encoding = item.headers.get("content-transfer-encoding");
  const incomplete = new AppError(
    "INCOMPLETE_DATA",
    "The attachment could not be verified against its MIME part.",
  );
  if (
    typeof boundary !== "string" ||
    !boundary ||
    !source
      .toString("latin1")
      .trimEnd()
      .endsWith("\n--" + boundary + "--") ||
    !key ||
    !/^[1-9]\d*(?:\.[1-9]\d*)*$/.test(key) ||
    typeof encoding !== "string" ||
    encoding.trim().toLowerCase() !== "base64"
  )
    throw incomplete;
  const row = await client.fetchOne(
    uid,
    { bodyParts: [{ key, maxLength: maxSourceBytes + 1 }] },
    { uid: true },
  );
  const part = row && row.uid === uid && row.bodyParts?.get(key);
  // Compare canonical base64 so a permissive decoder cannot hide invalid
  // characters, missing padding or a truncated final block. Ignore line wraps.
  if (
    !part ||
    !part.length ||
    part.length > maxSourceBytes ||
    part.toString("latin1").replace(/[ \t\r\n]+/g, "") !==
      item.content.toString("base64")
  )
    throw incomplete;
}

export class AdvancedIMAPAdapter extends IMAPAdapter {
  async changes(
    ctx: AccessContext,
    folder: string,
    validity: string,
    uids: number[],
  ) {
    if (!uids.length) return [];
    return this.mailbox(ctx, folder, validity, async (client) => {
      const rows = await client.fetchAll(
        uids.join(","),
        { flags: true },
        { uid: true },
      );
      return rows.map((m) => ({
        uid: m.uid,
        fingerprint: hash([
          m.uid,
          [...(m.flags ?? [])].sort(),
          m.modseq?.toString(),
        ]),
      }));
    });
  }
  private async source(
    client: ImapFlow,
    ref: MailRef,
    max: number,
    mode: "raw" | "preview" | "attachment",
  ) {
    let meta = await client.fetchOne(
      ref.uid,
      { size: true, flags: true, envelope: true },
      { uid: true },
    );
    if (!meta || !meta.envelope)
      meta = (await this.headerRows(client, [ref.uid]))[0] ?? false;
    if (!meta || meta.uid !== ref.uid)
      throw new AppError("NOT_FOUND", "Message is no longer available.");
    const oversized = (meta.size ?? Infinity) > max;
    if (oversized && mode !== "preview")
      throw new AppError(
        "CONTENT_TOO_LARGE",
        "Raw mail exceeds the 8 MiB parsing limit.",
      );
    const m = await client.fetchOne(
      ref.uid,
      {
        source: {
          maxLength: oversized
            ? 256 * 1024
            : mode === "attachment"
              ? max + 1
              : max,
        },
      },
      { uid: true },
    );
    if (!m || m.uid !== ref.uid || !m.source?.length)
      throw new AppError(
        "INCOMPLETE_DATA",
        "The requested message source is unavailable.",
      );
    if (mode === "attachment" && m.source.length > max)
      throw new AppError(
        "CONTENT_TOO_LARGE",
        "Raw mail exceeds the 8 MiB parsing limit.",
      );
    const incomplete = (meta.size ?? Infinity) !== m.source.length;
    if (incomplete && mode === "raw")
      throw new AppError(
        "INCOMPLETE_DATA",
        "The message size and source length differ. A full revision is unavailable.",
      );
    const flags = [...(meta.flags ?? [])].sort();
    return {
      meta,
      source: m.source,
      flags,
      modseq: meta.modseq?.toString(),
      revision:
        mode === "attachment" || oversized || incomplete
          ? undefined
          : hash([
              ref,
              flags,
              meta.modseq?.toString(),
              hash(m.source.toString("base64")),
            ]),
    };
  }
  async attachment(ctx: AccessContext, ref: MailRef, index: number) {
    return this.mailbox(ctx, ref.folder, ref.uidvalidity, async (client) => {
      const { source, meta } = await this.source(
        client,
        ref,
        maxSourceBytes,
        "attachment",
      );
      const parsed = await simpleParser(source, {
        skipHtmlToText: true,
        skipTextToHtml: true,
        skipImageLinks: true,
      });
      const item = selectAttachment(parsed, index);
      if (meta.size !== source.length)
        await verifyPart(client, ref.uid, source, parsed, item);
      return item;
    });
  }
  async raw(ctx: AccessContext, ref: MailRef, max = maxSourceBytes) {
    const { source, flags, modseq, revision } = await this.mailbox(
      ctx,
      ref.folder,
      ref.uidvalidity,
      (client) => this.source(client, ref, max, "raw"),
    );
    if (!revision)
      throw new AppError("INCOMPLETE_DATA", "No complete message revision.");
    return { source, flags, modseq, revision };
  }
  // Display and revision use the same read-only mailbox snapshot. Large
  // attachment-heavy mail may still expose body text, never a writable revision.
  async display(ctx: AccessContext, ref: MailRef) {
    const { source, meta, flags, revision } = await this.mailbox(
      ctx,
      ref.folder,
      ref.uidvalidity,
      (client) => this.source(client, ref, maxSourceBytes, "preview"),
    );
    const preview = source.subarray(0, 2 * 1024 * 1024);
    const parsed = await parseMessage(
      preview,
      131072,
      !revision || source.length > preview.length,
    );
    return {
      ...summary(meta, ref.folder, ref.uidvalidity),
      ...parsed,
      draft: flags.includes("\\Draft"),
      flags,
      ...(revision
        ? { revision }
        : {
            revision_unavailable:
              (meta.size ?? Infinity) > maxSourceBytes
                ? "CONTENT_TOO_LARGE"
                : "INCOMPLETE_DATA",
          }),
    };
  }
  async appendRaw(
    ctx: AccessContext,
    folder: string,
    raw: Buffer,
    flags: string[],
  ) {
    return this.using(
      ctx,
      async (client) => {
        const r = await client.append(folder, raw, flags);
        if (!r)
          throw new AppError(
            "WRITE_FAILED",
            "Server did not accept the appended message.",
          );
        return {
          folder,
          uidvalidity: String(r.uidValidity ?? ""),
          uid: Number(r.uid ?? 0),
        };
      },
      true,
    );
  }
  async mark(
    ctx: AccessContext,
    ref: MailRef,
    change: { seen?: boolean; flagged?: boolean; answered?: boolean },
    expectedRevision?: string,
  ) {
    const current = await this.raw(ctx, ref);
    if (expectedRevision && current.revision !== expectedRevision)
      throw new AppError("STALE_REVISION", "Message flags or content changed.");
    return this.using(
      ctx,
      async (c) => {
        const lock = await c.getMailboxLock(ref.folder, { readOnly: false });
        try {
          if (this.validity(c) !== ref.uidvalidity)
            throw new AppError(
              "STALE_REFERENCE",
              "Mailbox UIDVALIDITY changed.",
            );
          const flags = new Set(current.flags);
          for (const [key, flag] of [
            ["seen", "\\Seen"],
            ["flagged", "\\Flagged"],
            ["answered", "\\Answered"],
          ] as const) {
            const val = change[key];
            if (val !== undefined) {
              if (val) flags.add(flag);
              else flags.delete(flag);
            }
          }
          const r = await c.messageFlagsSet(ref.uid, [...flags], {
            uid: true,
            ...(current.modseq
              ? { unchangedSince: BigInt(current.modseq) }
              : {}),
          });
          if (!r)
            throw new AppError(
              "STALE_REVISION",
              "Conditional flag update was rejected.",
            );
          return { ref, flags: change };
        } finally {
          lock.release();
        }
      },
      true,
    );
  }
  async move(
    ctx: AccessContext,
    ref: MailRef,
    target: string,
    expectedRevision?: string,
  ) {
    if (
      expectedRevision &&
      (await this.raw(ctx, ref)).revision !== expectedRevision
    )
      throw new AppError("STALE_REVISION", "Message changed before moving.");
    return this.using(
      ctx,
      async (c) => {
        const lock = await c.getMailboxLock(ref.folder, { readOnly: false });
        try {
          if (this.validity(c) !== ref.uidvalidity)
            throw new AppError(
              "STALE_REFERENCE",
              "Mailbox UIDVALIDITY changed.",
            );
          const r = await c.messageMove(ref.uid, target, { uid: true });
          if (!r) throw new AppError("WRITE_FAILED", "Move was not accepted.");
          const dest = r.uidMap?.get(ref.uid);
          return {
            folder: target,
            uidvalidity: String(r.uidValidity ?? ""),
            uid: dest ?? 0,
            source: ref,
          };
        } finally {
          lock.release();
        }
      },
      true,
    );
  }
  async folder(
    ctx: AccessContext,
    action: "create" | "rename" | "delete",
    path: string,
    target?: string,
  ) {
    return this.using(
      ctx,
      async (c) => {
        if (action === "create") await c.mailboxCreate(path);
        else if (action === "rename") await c.mailboxRename(path, target!);
        else {
          const status = await c.status(path, { messages: true });
          if (!status || status.messages)
            throw new AppError(
              "FOLDER_NOT_EMPTY",
              "Folder still contains messages; move them with a frozen bulk plan first.",
            );
          await c.mailboxDelete(path);
        }
        return { path: target ?? path, action };
      },
      true,
    );
  }
}
