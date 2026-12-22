import type { MessageQueue } from "@fedify/fedify";
import type { Store } from "./store.ts";

/** What an app's webhook receives for an incoming activity. */
export type InboxPayload = {
  type: string; // Create, Update, Delete, Announce, Like, Follow, Undo, Accept, Reject, ...
  accounts: string[]; // handles of the app's accounts it concerns
  actorUrl: string;
  actorHandle: string | null; // @user@server
  object: unknown; // the object, as compact JSON-LD, when it could be fetched
  raw: unknown; // the whole activity, as compact JSON-LD
};

type Job = { appId: number; payload: InboxPayload; delivery: string; attempt: number };

const MAX_ATTEMPTS = 8; // the last retry waits about 2 hours
const TIMEOUT_MS = 15_000;

/** Delivers incoming activities to the apps' webhooks from a queue, retrying with backoff. */
export class Webhooks {
  constructor(
    private store: Store,
    private queue: MessageQueue,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async enqueue(appId: number, payload: InboxPayload): Promise<void> {
    const app = await this.store.appById(appId);
    if (!app?.webhook_url) return;
    const job: Job = { appId, payload, delivery: crypto.randomUUID(), attempt: 1 };
    await this.queue.enqueue(job);
  }

  listen(signal: AbortSignal): Promise<void> {
    return this.queue.listen((job: Job) => this.deliver(job), { signal });
  }

  async deliver(job: Job): Promise<void> {
    const app = await this.store.appById(job.appId);
    if (!app?.webhook_url) return;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${app.webhook_secret}`,
      "x-hub-delivery": job.delivery,
    };
    if (app.webhook_host) headers.host = app.webhook_host;
    let problem: string | null = null;
    try {
      const res = await this.fetchImpl(app.webhook_url, {
        method: "POST",
        headers,
        body: JSON.stringify(job.payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
      if (!res.ok) problem = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
    } catch (e) {
      problem = String(e);
    }
    if (!problem) return;
    console.error(`[webhook] ${app.name} ${job.payload.type} attempt ${job.attempt}: ${problem}`);
    if (job.attempt >= MAX_ATTEMPTS) return;
    const delay = 30_000 * 2 ** (job.attempt - 1);
    await this.queue.enqueue({ ...job, attempt: job.attempt + 1 }, { delay: { milliseconds: delay } as never });
  }
}
