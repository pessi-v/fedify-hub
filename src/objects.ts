import type { Context } from "@fedify/fedify";
import {
  Article,
  Document,
  Hashtag,
  Image,
  Mention,
  Note,
  Page,
  PUBLIC_COLLECTION,
  Tombstone,
} from "@fedify/vocab";
import { Temporal } from "temporal-polyfill";
import type { Account, ObjectData, StoredObject } from "./store.ts";

const CLASSES = { Note, Article, Page } as const;

export function objectUri(ctx: Context<unknown>, type: StoredObject["type"], id: string): URL {
  return ctx.getObjectUri(CLASSES[type] as typeof Note, { id });
}

export { CLASSES };

export function instant(date: Date): Temporal.Instant {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime());
}

/** Who an object is addressed to, from its visibility. */
export function addressing(
  ctx: Context<unknown>,
  account: Account,
  visibility: StoredObject["visibility"],
  recipients: string[],
): { tos: URL[]; ccs: URL[] } {
  const followers = ctx.getFollowersUri(account.handle);
  const direct = recipients.map((r) => new URL(r));
  switch (visibility) {
    case "public":
      return { tos: [PUBLIC_COLLECTION], ccs: [followers, ...direct] };
    case "unlisted":
      return { tos: [followers], ccs: [PUBLIC_COLLECTION, ...direct] };
    case "followers":
      return { tos: [followers], ccs: direct };
    case "direct":
      return { tos: direct, ccs: [] };
  }
}

export function toActivityPub(
  ctx: Context<unknown>,
  account: Account,
  o: StoredObject,
): Note | Article | Page | Tombstone {
  const id = objectUri(ctx, o.type, o.id);
  if (o.deleted_at) return new Tombstone({ id, deleted: instant(o.deleted_at) });
  const d = o.data;
  const { tos, ccs } = addressing(ctx, account, o.visibility, o.recipients);
  const tags = [
    ...(d.mentions ?? []).map((m) => new Mention({ href: new URL(m.href), name: m.name })),
    ...(d.hashtags ?? []).map(
      (h) => new Hashtag({ href: new URL(`/tags/${encodeURIComponent(h)}`, ctx.canonicalOrigin), name: `#${h}` }),
    ),
  ];
  const attachments = (d.attachments ?? []).map((a) => {
    const fields = { url: new URL(a.url), mediaType: a.mediaType ?? null, name: a.name ?? null };
    return a.mediaType?.startsWith("image/") ? new Image(fields) : new Document(fields);
  });
  return new CLASSES[o.type]({
    id,
    attribution: ctx.getActorUri(account.handle),
    tos,
    ccs,
    content: d.content,
    name: d.name ?? null,
    summary: d.summary ?? null,
    sensitive: d.sensitive ?? Boolean(d.summary),
    url: d.url ? new URL(d.url) : id,
    replyTarget: d.inReplyTo ? new URL(d.inReplyTo) : null,
    tags,
    attachments,
    published: instant(o.created_at),
    updated: o.updated_at.getTime() - o.created_at.getTime() > 1000 ? instant(o.updated_at) : null,
  });
}

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => escapes[c]!);
}

/** Plain text to HTML paragraphs, with links made clickable. */
export function textToHtml(text: string): string {
  const linkify = (line: string) =>
    escapeHtml(line).replace(
      /\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g,
      (url) => `<a href="${url}" rel="nofollow noopener" target="_blank">${url}</a>`,
    );
  return text
    .trim()
    .split(/\n{2,}/)
    .map((para) => `<p>${para.split("\n").map(linkify).join("<br>")}</p>`)
    .join("");
}

/** The HTML Mastodon writes for a mention, so the message reads "@alice@example.social …". */
export function mentionHtml(m: { href: string; url?: string | URL | null; name: string }): string {
  const [, user] = m.name.match(/^@([^@]+)/) ?? [null, m.name];
  return `<span class="h-card"><a href="${escapeHtml(String(m.url ?? m.href))}" class="u-url mention">@<span>${escapeHtml(user!)}</span></a></span>`;
}

/** Checks and normalises the object fields an app sends; throws a message for a 422 on bad input. */
export function parseObjectData(input: unknown): { type: StoredObject["type"]; data: ObjectData } {
  if (!input || typeof input !== "object") throw new InputError("Expected a JSON object");
  const i = input as Record<string, unknown>;
  const type = (i.type ?? "Note") as string;
  if (!(type in CLASSES)) throw new InputError("type must be Note, Article or Page");
  const str = (key: string, max: number) => {
    const v = i[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw new InputError(`${key} must be a string`);
    if (v.length > max) throw new InputError(`${key} is longer than ${max} characters`);
    return v;
  };
  const urlField = (key: string) => {
    const v = str(key, 2048);
    if (v === undefined) return undefined;
    if (!URL.canParse(v) || !/^https?:$/.test(new URL(v).protocol)) throw new InputError(`${key} must be an http(s) URL`);
    return v;
  };
  const text = str("text", 100_000);
  const html = str("content", 200_000);
  if (!text && !html) throw new InputError("Give text (plain) or content (HTML)");
  const attachments = Array.isArray(i.attachments) ? i.attachments.slice(0, 8) : [];
  const hashtags = Array.isArray(i.hashtags) ? i.hashtags.slice(0, 20) : [];
  const data: ObjectData = {
    content: html ?? textToHtml(text!),
    name: str("name", 500),
    summary: str("summary", 500),
    url: urlField("url"),
    inReplyTo: urlField("inReplyTo"),
    sensitive: typeof i.sensitive === "boolean" ? i.sensitive : undefined,
    attachments: attachments.map((a: Record<string, unknown>) => {
      if (typeof a?.url !== "string" || !URL.canParse(a.url)) throw new InputError("Each attachment needs a url");
      return {
        url: a.url,
        mediaType: typeof a.mediaType === "string" ? a.mediaType : undefined,
        name: typeof a.name === "string" ? a.name.slice(0, 1500) : undefined,
      };
    }),
    hashtags: hashtags.map((h: unknown) => {
      if (typeof h !== "string" || !/^[\p{L}\p{N}_]{1,100}$/u.test(h.replace(/^#/, "")))
        throw new InputError("Hashtags are letters, digits and _");
      return h.replace(/^#/, "");
    }),
  };
  for (const key of Object.keys(data) as (keyof ObjectData)[]) if (data[key] === undefined) delete data[key];
  return { type: type as StoredObject["type"], data };
}

export class InputError extends Error {}
