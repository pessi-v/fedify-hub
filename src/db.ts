import postgres from "postgres";

export type Sql = postgres.Sql<Record<string, never>>;

export function connect(url: string): Sql {
  return postgres(url, { max: 10, idle_timeout: 30, onnotice: () => {} }) as Sql;
}

export function databaseUrlFromEnv(env = process.env): string {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  const user = env.DB_USER ?? "fedify_hub";
  const password = encodeURIComponent(env.POSTGRES_PASSWORD ?? "");
  const host = env.DB_HOST ?? "localhost";
  const port = env.DB_PORT ?? "5432";
  const name = env.DB_NAME ?? "fedify_hub_development";
  return `postgres://${user}${password ? `:${password}` : ""}@${host}:${port}/${name}`;
}

// Each entry runs once, in order; the applied count is kept in schema_migrations.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE apps (
    id serial PRIMARY KEY,
    name text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]*$'),
    token_hash text NOT NULL UNIQUE,
    webhook_url text,
    -- sent as the Host header to webhook_url, for reaching an app through kamal-proxy
    webhook_host text,
    webhook_secret text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE accounts (
    id serial PRIMARY KEY,
    handle text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9_]{1,30}$'),
    app_id integer NOT NULL REFERENCES apps ON DELETE RESTRICT,
    actor_type text NOT NULL DEFAULT 'Service'
      CHECK (actor_type IN ('Service', 'Application', 'Person', 'Group', 'Organization')),
    name text NOT NULL,
    summary text,
    url text,
    icon_url text,
    -- JWK key pairs: [{ "privateKey": {...}, "publicKey": {...} }, ...]
    key_pairs jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE followers (
    account_id integer NOT NULL REFERENCES accounts ON DELETE CASCADE,
    actor_url text NOT NULL,
    inbox_url text NOT NULL,
    shared_inbox_url text,
    follow_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, actor_url)
  );

  CREATE TABLE following (
    account_id integer NOT NULL REFERENCES accounts ON DELETE CASCADE,
    target_url text NOT NULL,
    follow_id text NOT NULL UNIQUE,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'rejected')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, target_url)
  );

  CREATE TABLE objects (
    id uuid PRIMARY KEY,
    account_id integer NOT NULL REFERENCES accounts ON DELETE CASCADE,
    type text NOT NULL CHECK (type IN ('Note', 'Article', 'Page')),
    -- the app-supplied fields (see objects.ts), not JSON-LD
    data jsonb NOT NULL,
    visibility text NOT NULL CHECK (visibility IN ('public', 'unlisted', 'followers', 'direct')),
    -- actor URLs the object is addressed to directly (direct messages, mentions)
    recipients text[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE INDEX objects_outbox ON objects (account_id, created_at DESC) WHERE deleted_at IS NULL;
  `,
];

export async function migrate(sql: Sql): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (version integer NOT NULL)`;
  await sql.begin(async (tx) => {
    await tx`LOCK TABLE schema_migrations IN EXCLUSIVE MODE`;
    const [row] = await tx<{ version: number }[]>`SELECT max(version) AS version FROM schema_migrations`;
    const applied = row?.version ?? 0;
    for (let i = applied; i < MIGRATIONS.length; i++) {
      await tx.unsafe(MIGRATIONS[i]!);
      await tx`INSERT INTO schema_migrations (version) VALUES (${i + 1})`;
    }
  });
}
