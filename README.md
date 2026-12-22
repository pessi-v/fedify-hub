# fedify-hub

One ActivityPub server for the apps on gengib.re. It hosts their fediverse
accounts (`@laminaria@gengib.re`, later `@press@gengib.re` for Gengibre/metazine)
and does the federation for them: WebFinger, actors and keys, followers, signed
delivery with retries, and the inbox. Apps talk to it over a small internal HTTP
API and get the activities that concern them at a webhook.

Built with [Fedify](https://fedify.dev) 2 on Bun, with Postgres.

## How it fits

```
Mastodon etc. ─https─> Cloudflare ─> cloudflared on x270 ─> kamal-proxy ─> fedify-hub
                         gengib.re/ap/*, /.well-known/webfinger,           (Host: fedify-hub.internal)
                         /.well-known/nodeinfo, /nodeinfo/*
Laminaria, metazine ─http://kamal-proxy (Host: fedify-hub.internal)/internal/...─> fedify-hub
fedify-hub ─webhook─> the app that owns the account an activity concerns
```

Everything else on gengib.re still goes to metazine. Federation requests reach
the hub under the internal host name, so it rewrites them to `ORIGIN` before
verifying signatures.

## The internal API

Each app has a token (`Authorization: Bearer …`) and may only act for its own accounts.

| | |
|---|---|
| `GET /internal/health` | no token needed (kamal-proxy's health check) |
| `GET /internal/accounts/:handle` | handle, actor URI, follower and post counts |
| `PATCH /internal/accounts/:handle` | `{ name, summary, url, iconUrl }`; followers get an Update |
| `POST /internal/accounts/:handle/messages` | direct message: `{ to: ["@alice@example.social" or actor URL], text \| content }` |
| `POST /internal/accounts/:handle/posts` | `{ type: Note\|Article\|Page, text \| content, name, summary, url, inReplyTo, attachments, hashtags, visibility: public\|unlisted\|followers, mention: [...] }` |
| `PUT /internal/objects/:id`, `DELETE /internal/objects/:id` | edit or delete what an account published |
| `POST /internal/accounts/:handle/announce` | boost: `{ object: URL }` |
| `POST /internal/accounts/:handle/follow`, `DELETE …/follow` | `{ target: handle or actor URL }` |

`text` is plain text (paragraphs and links are made HTML); `content` is HTML.
Errors are JSON `{ error }`: 401 bad token, 404 not your account, 422 bad input
or no recipient found.

## Webhooks

For each incoming activity, the apps owning the accounts it concerns get a POST
with `Authorization: Bearer <webhook secret>` and

```json
{ "type": "Create", "accounts": ["laminaria"], "actorUrl": "...", "actorHandle": "@alice@example.social",
  "object": { ... }, "raw": { ... } }
```

An activity concerns an account if it came to its inbox, addresses or mentions
it, replies to or acts on its objects, or comes from an account it follows.
Follows of our accounts are accepted by the hub itself. Failed deliveries are
retried with backoff for about two hours.

## Admin

```sh
bun src/cli.ts app:create laminaria                 # prints the API token and webhook secret
bun src/cli.ts app:webhook metazine http://kamal-proxy/internal/ap/activity --webhook-host gengib.re
bun src/cli.ts account:create laminaria --app laminaria --name Laminaria --url https://laminaria.gengib.re
bun src/cli.ts account:import-keys press private.pem public.pem   # keep keys another server published
bun src/cli.ts apps; bun src/cli.ts accounts
```

In production: `kamal cli app:create …` (an alias for running these in the container).

## Development and tests

```sh
bun install
createdb fedify_hub_development && DATABASE_URL=postgres://localhost/fedify_hub_development bun run dev
bun test            # two hubs federating on localhost; needs a local Postgres
bun run typecheck
```

## Deploying

`kamal setup` the first time, then `kamal deploy` (from the last git commit).
Secrets: the Docker Hub token comes from Laminaria's credentials, and the database
password from `.kamal/postgres_password` (git-ignored). cloudflared on x270 needs
this rule before the `gengib.re` one:

```yaml
  - hostname: gengib.re
    path: ^/(ap/|\.well-known/(webfinger|nodeinfo)|nodeinfo/)
    service: http://localhost:80
    originRequest:
      httpHostHeader: fedify-hub.internal
```
