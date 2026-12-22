import type { Sql } from "./db.ts";

export type App = {
  id: number;
  name: string;
  webhook_url: string | null;
  webhook_host: string | null;
  webhook_secret: string;
};

export type JwkPair = { privateKey: JsonWebKey; publicKey: JsonWebKey };

export type Account = {
  id: number;
  handle: string;
  app_id: number;
  actor_type: "Service" | "Application" | "Person" | "Group" | "Organization";
  name: string;
  summary: string | null;
  url: string | null;
  icon_url: string | null;
  key_pairs: JwkPair[];
  created_at: Date;
  updated_at: Date;
};

export type Follower = {
  actor_url: string;
  inbox_url: string;
  shared_inbox_url: string | null;
};

export type StoredObject = {
  id: string;
  account_id: number;
  type: "Note" | "Article" | "Page";
  data: ObjectData;
  visibility: "public" | "unlisted" | "followers" | "direct";
  recipients: string[];
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
};

/** The fields an app may give an object; see objects.ts for how they become ActivityPub. */
export type ObjectData = {
  content: string; // HTML
  name?: string;
  summary?: string; // content warning
  url?: string;
  inReplyTo?: string;
  sensitive?: boolean;
  attachments?: { url: string; mediaType?: string; name?: string }[];
  mentions?: { href: string; name: string }[];
  hashtags?: string[];
};

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

export class Store {
  constructor(readonly sql: Sql) {}

  // apps

  async appByToken(token: string): Promise<App | null> {
    if (!token) return null;
    const hash = await sha256(token);
    const [app] = await this.sql<App[]>`
      SELECT id, name, webhook_url, webhook_host, webhook_secret FROM apps WHERE token_hash = ${hash}`;
    return app ?? null;
  }

  async appById(id: number): Promise<App | null> {
    const [app] = await this.sql<App[]>`
      SELECT id, name, webhook_url, webhook_host, webhook_secret FROM apps WHERE id = ${id}`;
    return app ?? null;
  }

  async appByName(name: string): Promise<App | null> {
    const [app] = await this.sql<App[]>`
      SELECT id, name, webhook_url, webhook_host, webhook_secret FROM apps WHERE name = ${name}`;
    return app ?? null;
  }

  /** Creates an app; returns it with its API token, which is only stored hashed. */
  async createApp(
    name: string,
    webhookUrl: string | null,
    webhookHost: string | null = null,
  ): Promise<App & { token: string }> {
    const token = randomToken();
    const [app] = await this.sql<App[]>`
      INSERT INTO apps (name, token_hash, webhook_url, webhook_host, webhook_secret)
      VALUES (${name}, ${await sha256(token)}, ${webhookUrl}, ${webhookHost}, ${randomToken()})
      RETURNING id, name, webhook_url, webhook_host, webhook_secret`;
    return { ...app!, token };
  }

  async rotateAppToken(name: string): Promise<string | null> {
    const token = randomToken();
    const rows = await this.sql`
      UPDATE apps SET token_hash = ${await sha256(token)} WHERE name = ${name} RETURNING id`;
    return rows.length ? token : null;
  }

  async setWebhook(name: string, url: string | null, host: string | null = null): Promise<boolean> {
    const rows = await this.sql`
      UPDATE apps SET webhook_url = ${url}, webhook_host = ${host} WHERE name = ${name} RETURNING id`;
    return rows.length > 0;
  }

  async listApps() {
    return this.sql<{ name: string; webhook_url: string | null; accounts: string[] }[]>`
      SELECT a.name, a.webhook_url,
             coalesce(array_agg(ac.handle ORDER BY ac.handle) FILTER (WHERE ac.id IS NOT NULL), '{}') AS accounts
      FROM apps a LEFT JOIN accounts ac ON ac.app_id = a.id
      GROUP BY a.id ORDER BY a.name`;
  }

  // accounts

  async account(handle: string): Promise<Account | null> {
    const [account] = await this.sql<Account[]>`SELECT * FROM accounts WHERE handle = ${handle}`;
    return account ?? null;
  }

  async accountById(id: number): Promise<Account | null> {
    const [account] = await this.sql<Account[]>`SELECT * FROM accounts WHERE id = ${id}`;
    return account ?? null;
  }

  async createAccount(a: {
    handle: string;
    appId: number;
    actorType: Account["actor_type"];
    name: string;
    summary?: string | null;
    url?: string | null;
    iconUrl?: string | null;
    keyPairs: JwkPair[];
  }): Promise<Account> {
    const [account] = await this.sql<Account[]>`
      INSERT INTO accounts (handle, app_id, actor_type, name, summary, url, icon_url, key_pairs)
      VALUES (${a.handle}, ${a.appId}, ${a.actorType}, ${a.name}, ${a.summary ?? null},
              ${a.url ?? null}, ${a.iconUrl ?? null}, ${this.sql.json(a.keyPairs as never)})
      RETURNING *`;
    return account!;
  }

  async updateAccount(
    id: number,
    fields: Partial<Pick<Account, "name" | "summary" | "url" | "icon_url" | "actor_type">>,
  ): Promise<Account> {
    const set = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    const [account] = await this.sql<Account[]>`
      UPDATE accounts SET ${this.sql(set as Record<string, string>)}, updated_at = now()
      WHERE id = ${id} RETURNING *`;
    return account!;
  }

  async replaceKeyPairs(id: number, keyPairs: JwkPair[]): Promise<void> {
    await this.sql`
      UPDATE accounts SET key_pairs = ${this.sql.json(keyPairs as never)}, updated_at = now()
      WHERE id = ${id}`;
  }

  async listAccounts() {
    return this.sql<{ handle: string; app: string; name: string; followers: number }[]>`
      SELECT ac.handle, a.name AS app, ac.name,
             (SELECT count(*)::int FROM followers f WHERE f.account_id = ac.id) AS followers
      FROM accounts ac JOIN apps a ON a.id = ac.app_id ORDER BY ac.handle`;
  }

  /** The oldest account: its key signs the shared inbox's fetches. */
  async firstHandle(): Promise<string | null> {
    const [row] = await this.sql<{ handle: string }[]>`SELECT handle FROM accounts ORDER BY id LIMIT 1`;
    return row?.handle ?? null;
  }

  async accountCount(): Promise<number> {
    const [row] = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM accounts`;
    return row!.n;
  }

  // followers and following

  async addFollower(accountId: number, f: Follower & { follow_id: string | null }): Promise<void> {
    await this.sql`
      INSERT INTO followers (account_id, actor_url, inbox_url, shared_inbox_url, follow_id)
      VALUES (${accountId}, ${f.actor_url}, ${f.inbox_url}, ${f.shared_inbox_url}, ${f.follow_id})
      ON CONFLICT (account_id, actor_url) DO UPDATE
        SET inbox_url = EXCLUDED.inbox_url, shared_inbox_url = EXCLUDED.shared_inbox_url,
            follow_id = EXCLUDED.follow_id`;
  }

  async removeFollower(accountId: number, actorUrl: string): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM followers WHERE account_id = ${accountId} AND actor_url = ${actorUrl} RETURNING 1`;
    return rows.length > 0;
  }

  async followers(accountId: number, offset: number, limit: number): Promise<Follower[]> {
    return this.sql<Follower[]>`
      SELECT actor_url, inbox_url, shared_inbox_url FROM followers
      WHERE account_id = ${accountId} ORDER BY created_at, actor_url
      OFFSET ${offset} LIMIT ${limit}`;
  }

  async followerCount(accountId: number): Promise<number> {
    const [row] = await this.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM followers WHERE account_id = ${accountId}`;
    return row!.n;
  }

  /** Local accounts whose follow of the given remote actor it has accepted. */
  async accountsFollowing(actorUrl: string): Promise<number[]> {
    const rows = await this.sql<{ account_id: number }[]>`
      SELECT account_id FROM following WHERE target_url = ${actorUrl} AND state = 'accepted'`;
    return rows.map((r) => r.account_id);
  }

  async addFollowing(accountId: number, targetUrl: string, followId: string): Promise<void> {
    await this.sql`
      INSERT INTO following (account_id, target_url, follow_id) VALUES (${accountId}, ${targetUrl}, ${followId})
      ON CONFLICT (account_id, target_url) DO UPDATE SET follow_id = EXCLUDED.follow_id, state = 'pending'`;
  }

  async following(accountId: number, targetUrl: string) {
    const [row] = await this.sql<{ follow_id: string; state: string }[]>`
      SELECT follow_id, state FROM following WHERE account_id = ${accountId} AND target_url = ${targetUrl}`;
    return row ?? null;
  }

  async removeFollowing(accountId: number, targetUrl: string): Promise<void> {
    await this.sql`DELETE FROM following WHERE account_id = ${accountId} AND target_url = ${targetUrl}`;
  }

  /** Marks one of our Follow requests accepted or rejected; returns the account it came from. */
  async settleFollowing(followId: string, state: "accepted" | "rejected"): Promise<number | null> {
    const [row] = await this.sql<{ account_id: number }[]>`
      UPDATE following SET state = ${state} WHERE follow_id = ${followId} RETURNING account_id`;
    return row?.account_id ?? null;
  }

  // objects

  async createObject(o: {
    accountId: number;
    type: StoredObject["type"];
    data: ObjectData;
    visibility: StoredObject["visibility"];
    recipients: string[];
  }): Promise<StoredObject> {
    const [row] = await this.sql<StoredObject[]>`
      INSERT INTO objects (id, account_id, type, data, visibility, recipients)
      VALUES (${crypto.randomUUID()}, ${o.accountId}, ${o.type}, ${this.sql.json(o.data as never)},
              ${o.visibility}, ${o.recipients})
      RETURNING *`;
    return row!;
  }

  async object(id: string): Promise<StoredObject | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const [row] = await this.sql<StoredObject[]>`SELECT * FROM objects WHERE id = ${id}`;
    return row ?? null;
  }

  async updateObject(id: string, data: ObjectData): Promise<StoredObject> {
    const [row] = await this.sql<StoredObject[]>`
      UPDATE objects SET data = ${this.sql.json(data as never)}, updated_at = now()
      WHERE id = ${id} RETURNING *`;
    return row!;
  }

  async deleteObject(id: string): Promise<void> {
    await this.sql`UPDATE objects SET deleted_at = now() WHERE id = ${id} AND deleted_at IS NULL`;
  }

  async outbox(accountId: number, offset: number, limit: number): Promise<StoredObject[]> {
    return this.sql<StoredObject[]>`
      SELECT * FROM objects
      WHERE account_id = ${accountId} AND deleted_at IS NULL AND visibility IN ('public', 'unlisted')
      ORDER BY created_at DESC OFFSET ${offset} LIMIT ${limit}`;
  }

  async outboxCount(accountId: number): Promise<number> {
    const [row] = await this.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM objects
      WHERE account_id = ${accountId} AND deleted_at IS NULL AND visibility IN ('public', 'unlisted')`;
    return row!.n;
  }

  async publicObjectCount(): Promise<number> {
    const [row] = await this.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM objects WHERE deleted_at IS NULL AND visibility IN ('public', 'unlisted')`;
    return row!.n;
  }
}
