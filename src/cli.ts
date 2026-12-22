import { parseArgs } from "node:util";
import { connect, databaseUrlFromEnv, migrate } from "./db.ts";
import { generateKeyPairs, rsaPemToJwk } from "./keys.ts";
import { textToHtml } from "./objects.ts";
import { Store, type Account } from "./store.ts";

const USAGE = `fedify-hub admin

  bun src/cli.ts apps
  bun src/cli.ts app:create <name> [--webhook URL] [--webhook-host HOST]
  bun src/cli.ts app:webhook <name> <URL | none> [--webhook-host HOST]
  bun src/cli.ts app:rotate-token <name>
  bun src/cli.ts app:webhook-secret <name>

  bun src/cli.ts accounts
  bun src/cli.ts account:create <handle> --app <name> --name "Display name"
        [--type Service|Application|Person|Group|Organization] [--summary TEXT] [--url URL] [--icon URL]
  bun src/cli.ts account:import-keys <handle> <private.pem> <public.pem>
        (keeps the RSA keys another server published for the account; adds a new Ed25519 pair)

Profile changes after creation go through the API (PATCH /internal/accounts/:handle),
so followers hear about them.`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    webhook: { type: "string" },
    "webhook-host": { type: "string" },
    app: { type: "string" },
    name: { type: "string" },
    type: { type: "string" },
    summary: { type: "string" },
    url: { type: "string" },
    icon: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
const [command, ...args] = positionals;
if (!command || values.help) {
  console.log(USAGE);
  process.exit(command ? 0 : 1);
}

const sql = connect(databaseUrlFromEnv());
await migrate(sql);
const store = new Store(sql);
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

try {
  switch (command) {
    case "apps":
      console.table(await store.listApps());
      break;
    case "app:create": {
      const [name] = args;
      if (!name) fail("Give the app a name");
      const app = await store.createApp(name!, values.webhook ?? null, values["webhook-host"] ?? null);
      console.log(`Created app ${app.name}.
API token (the app sends it as "Authorization: Bearer ..."; it is only stored hashed):
  ${app.token}
Webhook secret (the hub sends it to the app's webhook the same way):
  ${app.webhook_secret}`);
      break;
    }
    case "app:webhook": {
      const [name, url] = args;
      if (!name || !url) fail("Give the app's name and the webhook URL, or none");
      const ok = await store.setWebhook(name!, url === "none" ? null : url!, values["webhook-host"] ?? null);
      console.log(ok ? "Webhook updated." : `No app called ${name}`);
      break;
    }
    case "app:rotate-token": {
      const token = await store.rotateAppToken(args[0] ?? "");
      console.log(token ? `New API token:\n  ${token}` : `No app called ${args[0]}`);
      break;
    }
    case "app:webhook-secret": {
      const app = await store.appByName(args[0] ?? "");
      console.log(app ? app.webhook_secret : `No app called ${args[0]}`);
      break;
    }
    case "accounts":
      console.table(await store.listAccounts());
      break;
    case "account:create": {
      const [handle] = args;
      if (!handle || !/^[a-z0-9_]{1,30}$/.test(handle)) fail("A handle is 1-30 lowercase letters, digits or _");
      const app = await store.appByName(values.app ?? "");
      if (!app) fail("Give the owning app with --app");
      if (!values.name) fail("Give a display name with --name");
      const account = await store.createAccount({
        handle: handle!,
        appId: app!.id,
        actorType: (values.type ?? "Service") as Account["actor_type"],
        name: values.name!,
        summary: values.summary ? textToHtml(values.summary) : null,
        url: values.url ?? null,
        iconUrl: values.icon ?? null,
        keyPairs: await generateKeyPairs(),
      });
      console.log(`Created @${account.handle} for ${app!.name}.`);
      break;
    }
    case "account:import-keys": {
      const [handle, privatePath, publicPath] = args;
      const account = await store.account(handle ?? "");
      if (!account) fail(`No account @${handle}`);
      if (!privatePath || !publicPath) fail("Give the private and public PEM files");
      const rsa = rsaPemToJwk(await Bun.file(privatePath!).text(), await Bun.file(publicPath!).text());
      const ed = (await generateKeyPairs()).slice(1);
      await store.replaceKeyPairs(account!.id, [rsa, ...ed]);
      console.log(`@${handle} now uses the imported RSA key.`);
      break;
    }
    default:
      fail(USAGE);
  }
} finally {
  await sql.end({ timeout: 5 });
}
