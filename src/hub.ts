import {
  createFederation,
  type Context,
  type Federation,
  type InboxContext,
  type KvStore,
  type MessageQueue,
} from "@fedify/fedify";
import {
  Accept,
  Activity,
  Application,
  Create,
  Endpoints,
  Follow,
  getActorHandle,
  Group,
  Image,
  isActor,
  Note,
  Organization,
  Person,
  Reject,
  Service,
  Undo,
  type Actor,
} from "@fedify/vocab";
import { PostgresKvStore, PostgresMessageQueue } from "@fedify/postgres";
import type { Sql } from "./db.ts";
import { importKeyPairs } from "./keys.ts";
import { addressing, CLASSES, instant, objectUri, toActivityPub } from "./objects.ts";
import { Store, type Account, type StoredObject } from "./store.ts";
import { Webhooks, type InboxPayload } from "./webhooks.ts";

export const VERSION = "0.1.0";
const PAGE_SIZE = 50;

type Recipient = { id: URL; inboxId: URL; endpoints: { sharedInbox: URL } | null };

const ACTOR_CLASSES = { Service, Application, Person, Group, Organization } as const;

export type HubOptions = {
  sql: Sql;
  /** The canonical origin, e.g. https://gengib.re: actor ids and handles live here. */
  origin: string;
  /** Lets the hub talk to servers on private addresses (only for tests and development). */
  allowPrivateAddress?: boolean;
  /** Like Mastodon's secure mode: only answer signed requests for actors (used in tests). */
  authorizedFetch?: boolean;
  kv?: KvStore;
  queue?: MessageQueue;
  webhookQueue?: MessageQueue;
};

export type Hub = {
  federation: Federation<void>;
  store: Store;
  webhooks: Webhooks;
  origin: URL;
  context(): Context<void>;
  /** The ActivityPub actor for one of our accounts. */
  actor(ctx: Context<void>, account: Account): Promise<Actor>;
  /** Starts processing outgoing deliveries and webhooks; resolves when stopped. */
  startQueues(signal: AbortSignal): Promise<void>;
};

export function createHub(opts: HubOptions): Hub {
  const store = new Store(opts.sql);
  const origin = new URL(opts.origin);
  const webhooks = new Webhooks(
    store,
    opts.webhookQueue ??
      new PostgresMessageQueue(opts.sql, { tableName: "hub_webhook_queue", channelName: "hub_webhook" }),
  );

  const federation = createFederation<void>({
    kv: opts.kv ?? new PostgresKvStore(opts.sql),
    queue: opts.queue ?? new PostgresMessageQueue(opts.sql),
    manuallyStartQueue: true,
    origin: origin.origin,
    allowPrivateAddress: opts.allowPrivateAddress ?? false,
    userAgent: { software: `fedify-hub/${VERSION}`, url: origin },
  });

  // actors

  federation
    .setActorDispatcher("/ap/actors/{identifier}", async (ctx, identifier) => {
      const account = await store.account(identifier);
      return account ? buildActor(ctx, account) : null;
    })
    .setKeyPairsDispatcher(async (_ctx, identifier) => {
      const account = await store.account(identifier);
      return account ? importKeyPairs(account.key_pairs) : [];
    })
    .authorize(async (ctx) => !opts.authorizedFetch || (await ctx.getSignedKey()) !== null);

  async function buildActor(ctx: Context<void>, account: Account): Promise<Actor> {
    const handle = account.handle;
    const keyPairs = await ctx.getActorKeyPairs(handle);
    return new ACTOR_CLASSES[account.actor_type]({
      id: ctx.getActorUri(handle),
      preferredUsername: handle,
      name: account.name,
      summary: account.summary,
      url: account.url ? new URL(account.url) : null,
      icon: account.icon_url ? new Image({ url: new URL(account.icon_url) }) : null,
      inbox: ctx.getInboxUri(handle),
      outbox: ctx.getOutboxUri(handle),
      followers: ctx.getFollowersUri(handle),
      endpoints: new Endpoints({ sharedInbox: ctx.getInboxUri() }),
      publicKey: keyPairs[0]?.cryptographicKey ?? null,
      assertionMethods: keyPairs.map((k) => k.multikey),
      manuallyApprovesFollowers: false,
      discoverable: true,
      indexable: true,
      published: instant(account.created_at),
    });
  }

  // collections

  federation
    .setFollowersDispatcher("/ap/actors/{identifier}/followers", async (_ctx, identifier, cursor) => {
      const account = await store.account(identifier);
      if (!account || cursor === null) return null;
      const offset = Number.parseInt(cursor, 10) || 0;
      const rows = await store.followers(account.id, offset, PAGE_SIZE);
      const items: Recipient[] = rows.map((f) => ({
        id: new URL(f.actor_url),
        inboxId: new URL(f.inbox_url),
        endpoints: f.shared_inbox_url ? { sharedInbox: new URL(f.shared_inbox_url) } : null,
      }));
      return { items, nextCursor: rows.length === PAGE_SIZE ? String(offset + PAGE_SIZE) : null };
    })
    .setCounter(async (_ctx, identifier) => {
      const account = await store.account(identifier);
      return account ? store.followerCount(account.id) : null;
    })
    .setFirstCursor(() => "0");

  federation
    .setOutboxDispatcher("/ap/actors/{identifier}/outbox", async (ctx, identifier, cursor) => {
      const account = await store.account(identifier);
      if (!account || cursor === null) return null;
      const offset = Number.parseInt(cursor, 10) || 0;
      const rows = await store.outbox(account.id, offset, PAGE_SIZE);
      return {
        items: rows.map((o) => createActivity(ctx, account, o)),
        nextCursor: rows.length === PAGE_SIZE ? String(offset + PAGE_SIZE) : null,
      };
    })
    .setCounter(async (_ctx, identifier) => {
      const account = await store.account(identifier);
      return account ? store.outboxCount(account.id) : null;
    })
    .setFirstCursor(() => "0");

  // objects: public ones for anyone, the others only for the servers they were sent to

  for (const [type, cls] of Object.entries(CLASSES) as [StoredObject["type"], typeof Note][]) {
    federation
      .setObjectDispatcher(cls, `/ap/${type.toLowerCase()}s/{id}`, async (ctx, values) => {
        const o = await store.object(values.id!);
        if (!o || o.type !== type) return null;
        const account = await store.accountById(o.account_id);
        return account ? (toActivityPub(ctx, account, o) as never) : null;
      })
      .authorize(async (ctx, values) => {
        const o = await store.object(values.id!);
        if (!o || o.visibility === "public" || o.visibility === "unlisted" || o.deleted_at) return true;
        const owner = await ctx.getSignedKeyOwner();
        if (!owner?.id) return false;
        if (o.recipients.includes(owner.id.href)) return true;
        if (o.visibility === "followers") {
          return (await store.followers(o.account_id, 0, 100_000)).some((f) => f.actor_url === owner.id!.href);
        }
        return false;
      });
  }

  // inbox

  federation
    .setInboxListeners("/ap/actors/{identifier}/inbox", "/ap/inbox")
    .on(Follow, async (ctx, follow) => {
      const target = ctx.parseUri(follow.objectId);
      if (target?.type !== "actor") return;
      const account = await store.account(target.identifier);
      const follower = await follow.getActor({
        documentLoader: account ? await ctx.getDocumentLoader({ identifier: account.handle }) : ctx.documentLoader,
        contextLoader: ctx.contextLoader,
      });
      if (!account || !follower?.id || !follower.inboxId) return;
      await store.addFollower(account.id, {
        actor_url: follower.id.href,
        inbox_url: follower.inboxId.href,
        shared_inbox_url: follower.endpoints?.sharedInbox?.href ?? null,
        follow_id: follow.id?.href ?? null,
      });
      await ctx.sendActivity(
        { identifier: account.handle },
        follower,
        new Accept({
          id: new URL(`#accepts/${crypto.randomUUID()}`, ctx.getActorUri(account.handle)),
          actor: ctx.getActorUri(account.handle),
          object: follow,
        }),
      );
      await forward(ctx, follow, [account]);
    })
    .on(Undo, async (ctx, undo) => {
      const object = await undo.getObject(ctx);
      if (object instanceof Follow) {
        const target = ctx.parseUri(object.objectId);
        const account = target?.type === "actor" ? await store.account(target.identifier) : null;
        if (account && undo.actorId && (await store.removeFollower(account.id, undo.actorId.href))) {
          await forward(ctx, undo, [account]);
        }
        return;
      }
      await forward(ctx, undo);
    })
    .on(Accept, async (ctx, accept) => settle(ctx, accept, "accepted"))
    .on(Reject, async (ctx, reject) => settle(ctx, reject, "rejected"))
    .on(Activity, async (ctx, activity) => forward(ctx, activity))
    // servers in secure mode only answer signed fetches, including for the
    // senders' keys: the shared inbox signs them with the oldest account's key
    .setSharedKeyDispatcher(async () => {
      const handle = await store.firstHandle();
      return handle ? { identifier: handle } : null;
    })
    .onError((_ctx, error) => console.error("[inbox]", error));

  async function settle(ctx: InboxContext<void>, activity: Accept | Reject, state: "accepted" | "rejected") {
    const followId = activity.objectId?.href;
    const accountId = followId ? await store.settleFollowing(followId, state) : null;
    const account = accountId ? await store.accountById(accountId) : null;
    if (account) await forward(ctx, activity, [account]);
  }

  /**
   * Hands an incoming activity to the apps it concerns: the owner of the inbox
   * it came to, of any local account it addresses or mentions, of a local object
   * it replies to or acts on, and of any local account following the sender.
   */
  async function forward(ctx: InboxContext<void>, activity: Activity, known: Account[] = []) {
    const accounts = new Map(known.map((a) => [a.id, a]));
    const add = async (handle: string) => {
      const a = await store.account(handle);
      if (a) accounts.set(a.id, a);
    };
    const addOwnerOf = async (url: URL | null | undefined) => {
      const parsed = ctx.parseUri(url ?? null);
      if (parsed?.type === "actor") await add(parsed.identifier);
      else if (parsed?.type === "object") {
        const o = await store.object(String(parsed.values.id));
        const a = o && (await store.accountById(o.account_id));
        if (a) accounts.set(a.id, a);
      }
    };
    if (ctx.recipient) await add(ctx.recipient);
    for (const url of [...activity.toIds, ...activity.ccIds, ...activity.btoIds, ...activity.bccIds]) {
      await addOwnerOf(url);
    }
    await addOwnerOf(activity.objectId);
    let object: unknown = null;
    try {
      const o = await activity.getObject(ctx);
      if (o) {
        object = await o.toJsonLd({ format: "compact" });
        await addOwnerOf(o.replyTargetId);
        for await (const tag of o.getTags(ctx)) if ("href" in tag) await addOwnerOf(tag.href as URL | null);
      }
    } catch (e) {
      // the object may be gone (a Delete) or unreachable: forward what we have
      object = activity.objectId ? { id: activity.objectId.href } : null;
    }
    if (activity.actorId) {
      for (const id of await store.accountsFollowing(activity.actorId.href)) {
        const a = await store.accountById(id);
        if (a) accounts.set(a.id, a);
      }
    }
    if (accounts.size === 0) return;

    const raw = (await activity.toJsonLd({ format: "compact" })) as Record<string, unknown>;
    const actor = await activity.getActor(ctx).catch(() => null);
    const byApp = new Map<number, string[]>();
    for (const a of accounts.values()) byApp.set(a.app_id, [...(byApp.get(a.app_id) ?? []), a.handle]);
    for (const [appId, handles] of byApp) {
      const payload: InboxPayload = {
        type: String(raw.type ?? "Activity"),
        accounts: handles,
        actorUrl: activity.actorId?.href ?? "",
        actorHandle: actor && isActor(actor) ? await getActorHandle(actor).catch(() => null) : null,
        object,
        raw,
      };
      await webhooks.enqueue(appId, payload);
    }
  }

  // nodeinfo

  federation.setNodeInfoDispatcher("/nodeinfo/2.1", async () => {
    const users = await store.accountCount();
    return {
      software: {
        name: "fedify-hub",
        version: VERSION,
        homepage: origin,
      },
      protocols: ["activitypub"],
      openRegistrations: false,
      usage: {
        users: { total: users, activeHalfyear: users, activeMonth: users },
        localPosts: await store.publicObjectCount(),
        localComments: 0,
      },
    };
  });

  return {
    federation,
    store,
    webhooks,
    origin,
    context: () => federation.createContext(origin, undefined),
    actor: buildActor,
    async startQueues(signal) {
      await Promise.all([federation.startQueue(undefined, { signal }), webhooks.listen(signal)]);
    },
  };
}

/** The Create activity for one of our objects. */
export function createActivity(ctx: Context<void>, account: Account, o: StoredObject): Create {
  const { tos, ccs } = addressing(ctx, account, o.visibility, o.recipients);
  const id = objectUri(ctx, o.type, o.id);
  return new Create({
    id: new URL(`${id.href}#create`),
    actor: ctx.getActorUri(account.handle),
    tos,
    ccs,
    object: toActivityPub(ctx, account, o) as never,
    published: instant(o.created_at),
  });
}
