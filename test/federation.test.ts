// Two hubs on localhost federating with each other, each with its own database:
// hub A hosts @laminaria (an app without a webhook), hub B hosts @alice, whose
// app's webhook is a capturing server. Needs a local Postgres (TEST_DATABASE_URL
// names the server; the databases fedify_hub_test_a and _b are created).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { InProcessMessageQueue, MemoryKvStore } from "@fedify/fedify";
import postgres from "postgres";
import { connect, migrate, type Sql } from "../src/db.ts";
import { generateKeyPairs } from "../src/keys.ts";
import { createHub, type Hub } from "../src/hub.ts";
import { handler } from "../src/server.ts";
import type { InboxPayload } from "../src/webhooks.ts";

const SERVER = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/postgres";
const PORT_A = 4101;
const PORT_B = 4102;
const PORT_HOOK = 4103;

type Side = { hub: Hub; sql: Sql; server: ReturnType<typeof Bun.serve>; token: string; base: string };
const stop = new AbortController();
const received: { auth: string | null; payload: InboxPayload }[] = [];
let a: Side, b: Side, hook: ReturnType<typeof Bun.serve>;

async function freshDatabase(name: string): Promise<Sql> {
  const admin = postgres(SERVER, { onnotice: () => {} });
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(SERVER);
  url.pathname = `/${name}`;
  const sql = connect(url.href);
  await migrate(sql);
  return sql;
}

async function side(
  port: number,
  db: string,
  appName: string,
  handle: string,
  webhook: string | null,
  authorizedFetch = false,
): Promise<Side> {
  const sql = await freshDatabase(db);
  const base = `http://localhost:${port}`;
  const hub = createHub({
    sql,
    origin: base,
    allowPrivateAddress: true,
    authorizedFetch,
    kv: new MemoryKvStore(),
    queue: new InProcessMessageQueue(),
    webhookQueue: new InProcessMessageQueue(),
  });
  const app = await hub.store.createApp(appName, webhook);
  await hub.store.createAccount({
    handle,
    appId: app.id,
    actorType: "Service",
    name: handle[0]!.toUpperCase() + handle.slice(1),
    keyPairs: await generateKeyPairs(),
  });
  const server = Bun.serve({ port, fetch: handler(hub) });
  hub.startQueues(stop.signal).catch(() => {});
  return { hub, sql, server, token: app.token, base };
}

function api(s: Side, method: string, path: string, body?: unknown, token = s.token) {
  return fetch(`${s.base}/internal${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function waitFor<T>(find: () => T | undefined, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const found = find();
    if (found !== undefined) return found;
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting");
}

beforeAll(async () => {
  hook = Bun.serve({
    port: PORT_HOOK,
    async fetch(req) {
      received.push({ auth: req.headers.get("authorization"), payload: await req.json() });
      return new Response("ok");
    },
  });
  a = await side(PORT_A, "fedify_hub_test_a", "laminaria", "laminaria", null);
  // B is in secure mode, like many Mastodon servers: A must sign its fetches
  b = await side(PORT_B, "fedify_hub_test_b", "receiver", "alice", `http://localhost:${PORT_HOOK}/hook`, true);
});

afterAll(async () => {
  stop.abort();
  for (const s of [a, b]) {
    s?.server.stop(true);
    await s?.sql.end({ timeout: 1 });
  }
  hook?.stop(true);
});

const ALICE = `http://localhost:${PORT_B}/ap/actors/alice`;
const LAMINARIA = `http://localhost:${PORT_A}/ap/actors/laminaria`;

describe("discovery", () => {
  test("WebFinger finds an account by its handle", async () => {
    const res = await fetch(`${a.base}/.well-known/webfinger?resource=acct:laminaria@localhost:${PORT_A}`);
    expect(res.status).toBe(200);
    const jrd = (await res.json()) as { links: { rel: string; href: string }[] };
    expect(jrd.links.find((l) => l.rel === "self")?.href).toBe(LAMINARIA);
  });

  test("the actor document has keys, inboxes and collections", async () => {
    const res = await fetch(LAMINARIA, { headers: { accept: "application/activity+json" } });
    expect(res.status).toBe(200);
    const actor = (await res.json()) as Record<string, any>;
    expect(actor.type).toBe("Service");
    expect(actor.preferredUsername).toBe("laminaria");
    expect(actor.inbox).toBe(`${LAMINARIA}/inbox`);
    expect(actor.endpoints.sharedInbox).toBe(`${a.base}/ap/inbox`);
    expect(actor.publicKey.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(actor.assertionMethod?.length ?? 0).toBeGreaterThan(0);
  });

  test("NodeInfo counts the accounts", async () => {
    const res = await fetch(`${a.base}/nodeinfo/2.1`);
    const info = (await res.json()) as Record<string, any>;
    expect(info.software.name).toBe("fedify-hub");
    expect(info.usage.users.total).toBe(1);
  });

  test("unknown accounts and paths are 404", async () => {
    expect((await fetch(`${a.base}/ap/actors/nobody`, { headers: { accept: "application/activity+json" } })).status).toBe(404);
    expect((await fetch(`${a.base}/elsewhere`)).status).toBe(404);
  });
});

describe("the internal API", () => {
  test("needs the app's token, and only reaches the app's own accounts", async () => {
    expect((await api(a, "GET", "/accounts/laminaria", undefined, "wrong")).status).toBe(401);
    const other = await a.hub.store.createApp("other", null);
    expect((await api(a, "GET", "/accounts/laminaria", undefined, other.token)).status).toBe(404);
    const res = await api(a, "GET", "/accounts/laminaria");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).handle).toBe(`@laminaria@localhost:${PORT_A}`);
  });

  test("health needs no token", async () => {
    expect((await fetch(`${a.base}/internal/health`)).status).toBe(200);
  });

  test("bad input is a 422", async () => {
    expect((await api(a, "POST", "/accounts/laminaria/messages", { to: [ALICE] })).status).toBe(422);
    expect((await api(a, "POST", "/accounts/laminaria/messages", { to: [], text: "hi" })).status).toBe(422);
    const res = await api(a, "POST", "/accounts/laminaria/messages", {
      to: [`http://localhost:${PORT_B}/ap/actors/nobody`],
      text: "hi",
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as any).unresolved).toHaveLength(1);
  });
});

describe("secure mode", () => {
  test("a server in secure mode refuses unsigned fetches of its actors", async () => {
    const res = await fetch(ALICE, { headers: { accept: "application/activity+json" } });
    expect(res.status).toBe(401);
  });
});

describe("direct messages", () => {
  let objectUrl: string;

  test("arrive at the recipient's server as a mention addressed only to them", async () => {
    const res = await api(a, "POST", "/accounts/laminaria/messages", {
      to: [ALICE],
      text: "Your timeline has a new comment.\nSee https://laminaria.example/t/abc",
    });
    expect(res.status).toBe(201);
    const sent = (await res.json()) as any;
    expect(sent.delivered[0].actor).toBe(ALICE);
    objectUrl = sent.uri;

    const got = await waitFor(() => received.find((r) => r.payload.type === "Create"));
    const secret = (await b.hub.store.appByName("receiver"))!.webhook_secret;
    expect(got.auth).toBe(`Bearer ${secret}`);
    expect(got.payload.accounts).toEqual(["alice"]);
    expect(got.payload.actorUrl).toBe(LAMINARIA);
    const note = got.payload.object as Record<string, any>;
    expect(note.type).toBe("Note");
    expect(note.to).toBe(ALICE);
    expect(note.cc).toBeUndefined();
    expect(note.content).toContain('class="u-url mention"');
    expect(note.content).toContain("Your timeline has a new comment.<br>See <a href=");
    expect(note.tag).toMatchObject({ type: "Mention", href: ALICE });
  });

  test("can't be fetched by anyone else", async () => {
    const res = await fetch(objectUrl, { headers: { accept: "application/activity+json" } });
    expect(res.status).not.toBe(200);
  });
});

describe("following and posting", () => {
  test("a remote account can follow, and is accepted", async () => {
    const res = await api(b, "POST", "/accounts/alice/follow", { target: LAMINARIA });
    expect(res.status).toBe(202);
    const accepted = await waitFor(() => received.find((r) => r.payload.type === "Accept"));
    expect(accepted.payload.accounts).toEqual(["alice"]);
    const laminaria = (await a.hub.store.account("laminaria"))!;
    expect(await a.hub.store.followerCount(laminaria.id)).toBe(1);
    const alice = (await b.hub.store.account("alice"))!;
    expect((await b.hub.store.following(alice.id, LAMINARIA))?.state).toBe("accepted");
  });

  test("public posts reach followers, and so do deletions", async () => {
    const res = await api(a, "POST", "/accounts/laminaria/posts", {
      text: "Laminaria now has timelines of the Paris Commune. #history",
      hashtags: ["history"],
    });
    expect(res.status).toBe(201);
    const post = (await res.json()) as any;

    const created = await waitFor(() =>
      received.find((r) => r.payload.type === "Create" && (r.payload.object as any)?.id === post.uri),
    );
    expect(created.payload.accounts).toEqual(["alice"]);
    expect(["as:Public", "https://www.w3.org/ns/activitystreams#Public"]).toContain((created.payload.object as any).to);

    // public objects can be fetched by anyone
    const fetched = await fetch(post.uri, { headers: { accept: "application/activity+json" } });
    expect(fetched.status).toBe(200);

    expect((await api(a, "DELETE", `/objects/${post.id}`)).status).toBe(200);
    const deleted = await waitFor(() => received.find((r) => r.payload.type === "Delete"));
    expect((deleted.payload.raw as any).object.id ?? (deleted.payload.raw as any).object).toBe(post.uri);
    const gone = await fetch(post.uri, { headers: { accept: "application/activity+json" } });
    expect(gone.status).toBe(410);
  });

  test("unfollowing removes the follower", async () => {
    expect((await api(b, "DELETE", "/accounts/alice/follow", { target: LAMINARIA })).status).toBe(200);
    const laminaria = (await a.hub.store.account("laminaria"))!;
    const until = Date.now() + 10_000;
    while (Date.now() < until && (await a.hub.store.followerCount(laminaria.id)) > 0) await Bun.sleep(50);
    expect(await a.hub.store.followerCount(laminaria.id)).toBe(0);
  });
});
