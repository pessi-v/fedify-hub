import { connect, databaseUrlFromEnv, migrate } from "./db.ts";
import { createHub, type Hub } from "./hub.ts";
import { handleInternal } from "./internal.ts";

const MAX_BODY = 1024 * 1024;

/**
 * Handles one request. /internal/ is the apps' API; everything else is
 * federation. Federation requests reach us under another Host name (through
 * cloudflared and kamal-proxy), so they are rewritten to the canonical origin
 * before Fedify sees them: HTTP signatures cover the public host and path.
 */
export function handler(hub: Hub) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/internal/")) return handleInternal(hub, req);

    const canonical = new URL(url.pathname + url.search, hub.origin);
    const headers = new Headers(req.headers);
    headers.set("host", canonical.host);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    const res = await hub.federation.fetch(new Request(canonical, { method: req.method, headers, body }), {
      contextData: undefined,
      onNotFound: () => new Response("Not found", { status: 404 }),
      onNotAcceptable: () => new Response("Not acceptable", { status: 406 }),
    });
    if (res.status >= 400 && res.status !== 404) console.log(`${req.method} ${url.pathname} -> ${res.status}`);
    return res;
  };
}

if (import.meta.main) {
  const origin = process.env.ORIGIN;
  if (!origin) throw new Error("Set ORIGIN, the public origin of the accounts (e.g. https://gengib.re)");
  const sql = connect(databaseUrlFromEnv());
  await migrate(sql);
  const hub = createHub({ sql, origin, allowPrivateAddress: process.env.ALLOW_PRIVATE_ADDRESS === "1" });
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
  const server = Bun.serve({
    port: Number(process.env.PORT ?? 3000),
    maxRequestBodySize: MAX_BODY,
    fetch: handler(hub),
  });
  console.log(`fedify-hub for ${origin} on port ${server.port}`);
  hub.startQueues(stop.signal).catch((e) => console.error("[queue]", e));
  stop.signal.addEventListener("abort", async () => {
    await server.stop();
    await sql.end({ timeout: 5 });
    process.exit(0);
  });
}
