import type { Context, DocumentLoader } from "@fedify/fedify";
import {
  Announce,
  Delete,
  Follow,
  getActorHandle,
  isActor,
  PUBLIC_COLLECTION,
  Tombstone,
  Undo,
  Update,
  type Actor,
} from "@fedify/vocab";
import { createActivity, type Hub } from "./hub.ts";
import { InputError, mentionHtml, objectUri, parseObjectData, toActivityPub } from "./objects.ts";
import type { Account, StoredObject } from "./store.ts";

/**
 * The API the apps use, under /internal/. Each app authenticates with its own
 * bearer token and may only act for its own accounts.
 *
 *   GET    /internal/health
 *   GET    /internal/accounts/:handle
 *   PATCH  /internal/accounts/:handle             { name?, summary?, url?, iconUrl? }
 *   POST   /internal/accounts/:handle/messages    { to: [handle or actor URL], text | content, ... }
 *   POST   /internal/accounts/:handle/posts       { type?, text | content, visibility?, mention?: [...], ... }
 *   PUT    /internal/objects/:id                  { text | content, ... }
 *   DELETE /internal/objects/:id
 *   POST   /internal/accounts/:handle/announce    { object: URL }
 *   POST   /internal/accounts/:handle/follow      { target: handle or actor URL }
 *   DELETE /internal/accounts/:handle/follow      { target: ... }
 */
export async function handleInternal(hub: Hub, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (req.method === "GET" && path === "/internal/health") return json({ ok: true });

  const app = await hub.store.appByToken(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  if (!app) return json({ error: "Unauthorized" }, 401);

  try {
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/internal\/accounts\/([a-z0-9_]+)(?:\/([a-z]+))?$/))) {
      const account = await hub.store.account(m[1]!);
      if (!account || account.app_id !== app.id) return json({ error: "No such account" }, 404);
      const action = `${req.method} ${m[2] ?? ""}`;
      switch (action) {
        case "GET ":
          return json(await describe(hub, account));
        case "PATCH ":
          return json(await updateProfile(hub, account, await body(req)));
        case "POST messages":
          return await sendMessage(hub, account, await body(req));
        case "POST posts":
          return await publish(hub, account, await body(req));
        case "POST announce":
          return await announce(hub, account, await body(req));
        case "POST follow":
          return await follow(hub, account, await body(req));
        case "DELETE follow":
          return await unfollow(hub, account, await body(req));
      }
      return json({ error: "Not found" }, 404);
    }
    if ((m = path.match(/^\/internal\/objects\/([0-9a-f-]{36})$/))) {
      const o = await hub.store.object(m[1]!);
      const account = o && (await hub.store.accountById(o.account_id));
      if (!o || !account || account.app_id !== app.id || o.deleted_at) return json({ error: "No such object" }, 404);
      if (req.method === "PUT") return await editObject(hub, account, o, await body(req));
      if (req.method === "DELETE") return await deleteObject(hub, account, o);
      if (req.method === "GET") return json(describeObject(hub.context(), o));
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof InputError) return json({ error: e.message }, 422);
    console.error("[internal]", e);
    return json({ error: "Internal error" }, 500);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

async function body(req: Request): Promise<Record<string, unknown>> {
  const data = await req.json().catch(() => null);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new InputError("Expected a JSON object");
  return data as Record<string, unknown>;
}

async function describe(hub: Hub, account: Account) {
  const ctx = hub.context();
  return {
    handle: `@${account.handle}@${hub.origin.host}`,
    uri: ctx.getActorUri(account.handle).href,
    name: account.name,
    summary: account.summary,
    url: account.url,
    iconUrl: account.icon_url,
    type: account.actor_type,
    followers: await hub.store.followerCount(account.id),
    posts: await hub.store.outboxCount(account.id),
  };
}

function describeObject(ctx: Context<void>, o: StoredObject) {
  return {
    id: o.id,
    uri: objectUri(ctx, o.type, o.id).href,
    type: o.type,
    visibility: o.visibility,
    recipients: o.recipients,
    createdAt: o.created_at,
  };
}

async function updateProfile(hub: Hub, account: Account, b: Record<string, unknown>) {
  const str = (k: string) => (b[k] === undefined ? undefined : b[k] === null ? null : String(b[k]));
  const name = str("name");
  if (name === null || name === "") throw new InputError("name can't be empty");
  const updated = await hub.store.updateAccount(account.id, {
    name,
    summary: str("summary"),
    url: str("url"),
    icon_url: str("iconUrl"),
  });
  const ctx = hub.context();
  const actor = await hub.actor(ctx, updated);
  {
    await ctx.sendActivity(
      { identifier: updated.handle },
      "followers",
      new Update({
        id: new URL(`#updates/${crypto.randomUUID()}`, ctx.getActorUri(updated.handle)),
        actor: actor.id,
        to: PUBLIC_COLLECTION,
        object: actor,
      }),
    );
  }
  return describe(hub, updated);
}

type Resolved = { input: string; actor: Actor; handle: string };

/** Looks up handles (@user@server, user@server) and actor URLs. */
/**
 * A document loader that signs its requests with the account's key: servers in
 * Mastodon's secure mode (authorized fetch) refuse unsigned ones.
 */
function loaderFor(ctx: Context<void>, account: Account): Promise<DocumentLoader> {
  return ctx.getDocumentLoader({ identifier: account.handle });
}

async function resolveActors(
  ctx: Context<void>,
  account: Account,
  inputs: unknown,
): Promise<{ found: Resolved[]; missing: string[] }> {
  const documentLoader = await loaderFor(ctx, account);
  if (!Array.isArray(inputs) || inputs.length === 0) throw new InputError("Give the recipients as a non-empty list");
  if (inputs.length > 100) throw new InputError("At most 100 recipients");
  const found: Resolved[] = [];
  const missing: string[] = [];
  for (const raw of inputs) {
    const input = String(raw).trim();
    const query = /^https?:\/\//.test(input) ? input : input.replace(/^@?/, "@");
    const object = await ctx.lookupObject(query, { documentLoader }).catch(() => null);
    if (object && isActor(object) && object.id && !found.some((f) => f.actor.id!.href === object.id!.href)) {
      found.push({ input, actor: object, handle: await getActorHandle(object).catch(() => input) });
    } else if (!object || !isActor(object)) {
      missing.push(input);
    }
  }
  return { found, missing };
}

/** A direct message: a Note addressed and mentioning only its recipients. */
async function sendMessage(hub: Hub, account: Account, b: Record<string, unknown>) {
  const ctx = hub.context();
  const { found, missing } = await resolveActors(ctx, account, b.to);
  if (found.length === 0) return json({ error: "None of the recipients could be found", unresolved: missing }, 422);
  const { type, data } = parseObjectData({ ...b, type: "Note" });
  const mentions = found.map((r) => ({ href: r.actor.id!.href, url: r.actor.url?.href ?? null, name: r.handle }));
  // put the mentions in front of the first paragraph, the way Mastodon writes them
  const lead = mentions.map(mentionHtml).join(" ");
  data.content = data.content.startsWith("<p>") ? `<p>${lead} ${data.content.slice(3)}` : `<p>${lead}</p>${data.content}`;
  data.mentions = mentions.map(({ href, name }) => ({ href, name }));
  const o = await hub.store.createObject({
    accountId: account.id,
    type,
    data,
    visibility: "direct",
    recipients: found.map((r) => r.actor.id!.href),
  });
  await ctx.sendActivity(
    { identifier: account.handle },
    found.map((r) => r.actor),
    createActivity(ctx, account, o),
  );
  return json(
    {
      ...describeObject(ctx, o),
      delivered: found.map((r) => ({ to: r.input, handle: r.handle, actor: r.actor.id!.href })),
      unresolved: missing,
    },
    201,
  );
}

const VISIBILITIES = ["public", "unlisted", "followers"] as const;

async function publish(hub: Hub, account: Account, b: Record<string, unknown>) {
  const ctx = hub.context();
  const visibility = (b.visibility ?? "public") as StoredObject["visibility"];
  if (!VISIBILITIES.includes(visibility as never)) throw new InputError("visibility must be public, unlisted or followers");
  const { type, data } = parseObjectData(b);
  const mentioned = b.mention ? (await resolveActors(ctx, account, b.mention)).found : [];
  if (mentioned.length) {
    data.mentions = mentioned.map((r) => ({ href: r.actor.id!.href, name: r.handle }));
  }
  const o = await hub.store.createObject({
    accountId: account.id,
    type,
    data,
    visibility,
    recipients: mentioned.map((r) => r.actor.id!.href),
  });
  const activity = createActivity(ctx, account, o);
  await ctx.sendActivity({ identifier: account.handle }, "followers", activity, { preferSharedInbox: true });
  if (mentioned.length) await ctx.sendActivity({ identifier: account.handle }, mentioned.map((r) => r.actor), activity);
  return json(describeObject(ctx, o), 201);
}

async function editObject(hub: Hub, account: Account, o: StoredObject, b: Record<string, unknown>) {
  const ctx = hub.context();
  const { data } = parseObjectData({ ...b, type: o.type });
  if (o.data.mentions) {
    data.mentions = o.data.mentions;
    // a message keeps its mentions in front, as sent
    if (o.visibility === "direct") {
      const lead = o.data.mentions.map(mentionHtml).join(" ");
      data.content = data.content.startsWith("<p>") ? `<p>${lead} ${data.content.slice(3)}` : `<p>${lead}</p>${data.content}`;
    }
  }
  const updated = await hub.store.updateObject(o.id, data);
  const object = toActivityPub(ctx, account, updated);
  const activity = new Update({
    id: new URL(`${objectUri(ctx, o.type, o.id).href}#updates/${Date.now()}`),
    actor: ctx.getActorUri(account.handle),
    tos: (object as { toIds: URL[] }).toIds,
    ccs: (object as { ccIds: URL[] }).ccIds,
    object: object as never,
  });
  await deliverToAudience(ctx, account, updated, activity);
  return json(describeObject(ctx, updated));
}

async function deleteObject(hub: Hub, account: Account, o: StoredObject) {
  const ctx = hub.context();
  await hub.store.deleteObject(o.id);
  const id = objectUri(ctx, o.type, o.id);
  const plain = toActivityPub(ctx, account, o) as { toIds: URL[]; ccIds: URL[] };
  const activity = new Delete({
    id: new URL(`${id.href}#delete`),
    actor: ctx.getActorUri(account.handle),
    tos: plain.toIds,
    ccs: plain.ccIds,
    object: new Tombstone({ id }),
  });
  await deliverToAudience(ctx, account, o, activity);
  return json({ deleted: true, uri: id.href });
}

/** Sends an activity about an object to whoever received the object. */
async function deliverToAudience(ctx: Context<void>, account: Account, o: StoredObject, activity: Update | Delete) {
  if (o.visibility !== "direct") {
    await ctx.sendActivity({ identifier: account.handle }, "followers", activity, { preferSharedInbox: true });
  }
  if (o.recipients.length) {
    const actors: Actor[] = [];
    const documentLoader = await loaderFor(ctx, account);
    for (const r of o.recipients) {
      const a = await ctx.lookupObject(r, { documentLoader }).catch(() => null);
      if (a && isActor(a)) actors.push(a);
    }
    if (actors.length) await ctx.sendActivity({ identifier: account.handle }, actors, activity);
  }
}

async function announce(hub: Hub, account: Account, b: Record<string, unknown>) {
  const ctx = hub.context();
  const target = typeof b.object === "string" && URL.canParse(b.object) ? new URL(b.object) : null;
  if (!target) throw new InputError("object must be the URL of what to boost");
  const activity = new Announce({
    id: new URL(`#announces/${crypto.randomUUID()}`, ctx.getActorUri(account.handle)),
    actor: ctx.getActorUri(account.handle),
    to: PUBLIC_COLLECTION,
    cc: ctx.getFollowersUri(account.handle),
    object: target,
  });
  await ctx.sendActivity({ identifier: account.handle }, "followers", activity, { preferSharedInbox: true });
  // tell the author too, so the boost shows up for them
  const documentLoader = await loaderFor(ctx, account);
  const original = await ctx.lookupObject(target, { documentLoader }).catch(() => null);
  const author = original && "attributionId" in original ? (original.attributionId as URL | null) : null;
  if (author) {
    const actor = await ctx.lookupObject(author, { documentLoader }).catch(() => null);
    if (actor && isActor(actor)) await ctx.sendActivity({ identifier: account.handle }, actor, activity);
  }
  return json({ announced: target.href, id: activity.id!.href }, 202);
}

async function follow(hub: Hub, account: Account, b: Record<string, unknown>) {
  const ctx = hub.context();
  const [target] = (await resolveActors(ctx, account, [b.target])).found;
  if (!target) return json({ error: "That account could not be found" }, 422);
  const id = new URL(`#follows/${crypto.randomUUID()}`, ctx.getActorUri(account.handle));
  await hub.store.addFollowing(account.id, target.actor.id!.href, id.href);
  await ctx.sendActivity(
    { identifier: account.handle },
    target.actor,
    new Follow({ id, actor: ctx.getActorUri(account.handle), object: target.actor.id }),
  );
  return json({ following: target.actor.id!.href, handle: target.handle, state: "pending" }, 202);
}

async function unfollow(hub: Hub, account: Account, b: Record<string, unknown>) {
  const ctx = hub.context();
  const [target] = (await resolveActors(ctx, account, [b.target])).found;
  if (!target) return json({ error: "That account could not be found" }, 422);
  const existing = await hub.store.following(account.id, target.actor.id!.href);
  if (!existing) return json({ error: "Not following that account" }, 404);
  await hub.store.removeFollowing(account.id, target.actor.id!.href);
  await ctx.sendActivity(
    { identifier: account.handle },
    target.actor,
    new Undo({
      id: new URL(`#undos/${crypto.randomUUID()}`, ctx.getActorUri(account.handle)),
      actor: ctx.getActorUri(account.handle),
      object: new Follow({
        id: new URL(existing.follow_id),
        actor: ctx.getActorUri(account.handle),
        object: target.actor.id,
      }),
    }),
  );
  return json({ unfollowed: target.actor.id!.href });
}

