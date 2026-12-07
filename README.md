# umbot

**English** | [Русский](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/README.ru)

A TypeScript framework for chatbots and voice skills. Write your conversation logic once and connect it to
Telegram, VK, MAX, Viber, Yandex Alice, or Sber Salute through adapters. You can also use it with a single platform
to keep conversation logic separate from its API.

[![npm version](https://badge.fury.io/js/umbot.svg)](https://www.npmjs.com/package/umbot)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue)](https://www.typescriptlang.org/)

[English documentation](https://www.maxim-m.ru/docs/umbot/en/) ·
[Examples](https://github.com/max36895/umbot/tree/main/examples) ·
[Issues](https://github.com/max36895/umbot/issues)

For debugging and monitoring, we recommend explicitly enabling [request diagnostics](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics).
Diagnostics are disabled by default, including dev: `bot.setAppConfig({ diagnostics: { enabled: true, trace: false } })`.
`onError`, `onSlowRequest`, and `onDiagnostic` provide request context; subscribing does not enable collection.

Optional message history and an LLM connector live in a separate entry point, `umbot/extPlugins`:
`createMessageHistory` and `createLlmConnector` are opt-in and add no dependencies.

## Quick start

Use **Node.js 20.20.2 or later** for the examples below — the same floor as the framework's `engines`.

### 1. Get a reply without a token

Try the conversation logic locally first. No Telegram account, bot token, or server is needed:

```bash
mkdir umbot-quickstart
cd umbot-quickstart
npm init -y
npm install umbot
```

Create `try.cjs` in this folder:

```js
const { BotTest } = require('umbot/test');
const { TelegramAdapter } = require('umbot/plugins');

const bot = new BotTest().use(new TelegramAdapter());

bot.addCommand('hello', ['hello'], (_, ctx) => {
    ctx.text = 'Hello from umbot!';
    console.log(ctx.text);
});

bot.simulate('hello', { userId: '12345' })
    .then(() => bot.close())
    .catch(() => {
        console.error('Could not run the offline example.');
        process.exitCode = 1;
    });
```

Run it:

```bash
node try.cjs
```

Expected output:

```text
Hello from umbot!
```

`BotTest` simulates an incoming Telegram message and runs your handler without calling Telegram.
The handler prints its reply to the terminal so you can see the result immediately.
This example uses JavaScript so you can try it without a TypeScript build step. The same handler works in the
TypeScript bot below. See [local testing](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/testing)
for interactive console testing and automated tests.

### 2. Run your bot in Telegram

**Create a bot and get its token.** Open [@BotFather](https://t.me/BotFather) in Telegram, press **Start**, and send
`/newbot`. Follow the prompts: choose a display name, then an available username ending in `bot`, such as
`my_umbot_echo_bot`. BotFather sends you a token and a link to your new bot. Keep both for the next steps.
The token controls your bot; treat it like a password. See the [official Telegram tutorial](https://core.telegram.org/bots/tutorial#obtain-your-bot-token).

**Generate a TypeScript project.** Open a terminal in the parent folder where you want to create it:

```bash
npx umbot create echo
cd echo
npm install
```

**Save the token.** Open the generated `.env` file in the `echo` project root, next to `package.json`.
Find `TELEGRAM_TOKEN` and paste the token from BotFather after `=`:

```dotenv
TELEGRAM_TOKEN=paste_your_token_here
```

Keep `.env` out of version control; the generated `.gitignore` already excludes it.

**Add your handlers.** Replace the generated `src/index.ts` with:

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new Bot()
    .setAppConfig({ env: './.env' })
    .use(new TelegramAdapter(process.env.TELEGRAM_TOKEN));

bot.addCommand('hello', ['/start', 'hello'], (_, ctx) => {
    ctx.text = 'Hello! Send me a message and I will repeat it.';
});

bot.addCommand('*', [], (_, ctx) => {
    ctx.text = `You said: ${ctx.userCommand}`;
});

bot.startPolling().catch(() => {
    console.error('Could not start polling. Check the bot configuration and logs.');
    process.exitCode = 1;
});
```

`setAppConfig` loads `.env` before the adapter reads the token. This example uses command callbacks;
the generated controller files can stay in place. For larger bots, you can use controller classes instead.

**Build and run** from the `echo` project root:

```bash
npm run build
npm start
```

Keep the terminal running. Open your bot using the link from BotFather, then press **Start** or send `/start`.
It should reply `Hello! Send me a message and I will repeat it.` Send `hello` to get the greeting again,
or another message to see it echoed. Press **Ctrl+C** in the terminal to stop the bot.

Long polling runs on your computer without HTTPS or a tunnel. Use a new bot for this example: an existing webhook
or another polling process using the same token prevents polling. If you are reusing a bot, see
[local platform testing](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/getting-started).
If it does not reply, check that the token is saved in the project-root `.env`, that you ran `npm start` from that
folder, and that the terminal reports no polling errors. `npx umbot doctor` can check your token and webhook setup.

To add umbot to an existing project, run `npm install umbot`. See the
[getting started guide](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/getting-started)
for controller-based applications and webhook setup.

## Why umbot?

The framework separates your conversation from platform request and response formats:

- **Shared conversation logic.** Reuse command handlers across connected platforms.
- **Common response components.** Work with text, buttons, cards, images, audio, and TTS through one interface.
- **State and storage.** Use session and user data, media token caching, and database adapters.
- **TypeScript tooling.** Typed APIs, a project generator, adapter scaffolding, and console testing with `BotTest`.
- **Extensible adapters and middleware.** Connect another platform or database without changing the core.
- **Regular expression validation.** Built-in protection against unsafe command patterns.

You can keep small bots in command callbacks or use a `BotController` class for larger conversations.
Adding an adapter connects another platform; platform-specific features can still require separate handling.

## Supported platforms

| Platform      | Adapter ID  | Shared features                                                                                             |
| :------------ | :---------- | :---------------------------------------------------------------------------------------------------------- |
| Telegram      | `telegram`  | Text, inline and reply keyboards, photos and media groups, voice, callbacks, inline queries, message events |
| VK            | `vk`        | Text, keyboards, carousels, voice, callback buttons                                                         |
| MAX           | `max_app`   | Text, inline keyboards, images, audio, callbacks, `bot_started` deep links                                  |
| Viber         | `viber`     | Text, keyboards, rich media; new bots require commercial terms                                              |
| Yandex Alice  | `alisa`     | Skill protocol: text, TTS, buttons, cards, sounds, state, authorization                                     |
| Sber Salute   | `smart_app` | SmartApp protocol: text, speech, buttons, cards, state                                                      |
| Marusia       | `marusia`   | Skill protocol for existing skills; registration of new skills is closed                                    |
| Your platform | Custom      | Implement a platform adapter                                                                                |

Telegram, VK, and MAX support both webhooks and long polling. The other built-in adapters use webhooks.
For webhook applications, use `bot.start()` instead of `bot.startPolling()`.
Register only the adapters you use. Each webhook secret verifies deliveries for its own platform, including on a shared URL.
See [webhook setup](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/configuration) before exposing private data or privileged actions.
You can test conversation logic offline with `BotTest`.

**The shared API covers common conversation features.** Polls, payments, message editing, and other platform-specific
operations are available through `controller.api` and platform API clients such as `TelegramRequest`, `VkRequest`,
`MaxRequest`, and `ViberRequest` from `umbot/plugins`. Each client also provides a generic `call(method)` method.
Some voice-platform directives require extending the relevant adapter.

See [platform integration](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/platform-integration)
for supported events, configuration, and limitations.

## Ecosystem

Additional npm packages connect through `bot.use()`. Install database drivers and additional platform dependencies
only when you need them.

| Package                                                                  | Purpose                                                                        |
| :----------------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)     | Relational databases through Knex.js: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL |
| [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)       | Yandex Database storage for skills and bots, including Yandex Cloud Functions  |
| [umbot-wechat-adapter](https://github.com/max36895/umbot-wechat-adapter) | WeChat Official Account (Weixin)                                               |

The full registry — versions, umbot compatibility, conformance status and the process for adding a package — is in the
[ecosystem and plugin registry](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/ecosystem).
A Slack adapter is in development and is not published yet.

```bash
npm install umbot umbot-knex-adapter knex pg
```

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { KnexAdapter } from 'umbot-knex-adapter';

const bot = new Bot()
    .use(new TelegramAdapter(process.env.TELEGRAM_TOKEN))
    .use(new KnexAdapter({ host: 'localhost', database: 'bot_db', options: { client: 'pg' } }));
```

To build your own extension, see the
[platform adapter contract](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/adapter/platformAdapter)
and [database adapter contract](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/adapter/external-db-adapter-spec).

## Developer tools

The CLI generates projects and scaffolds extensions:

```bash
npx umbot add platform MyPlatform
npx umbot add db MyDatabase
npx umbot add middleware myMiddleware
```

Generated platform adapters compile and include a test; implementing the actual platform API is left to you.
Projects created by the CLI require Node.js 24 (`engines`); the framework itself supports Node.js 20.20.2 or later.
The CLI also provides `doctor` for token and webhook diagnostics and `webhook` for Telegram and MAX setup.
See the [CLI reference](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/cli/README).

### Visual editor

[Umbot Flow](https://flow.maxim-m.ru) lets you design a conversation on a canvas and export a JSON file.
Open **Validate & Export**, download the file, and copy the CLI command shown in the dialog. Run it in the
folder containing the downloaded file. For an export named `flow.json`, the command is:

```bash
npx umbot create from-flow flow.json --output ./my-bot
```

The filename comes from your project name; use the actual downloaded filename instead of `flow.json` if it differs.

Add `--usecloud` to generate a Yandex Cloud Functions project. Its `npm run deploy` builds
the handler and umbot into one JavaScript file before uploading it.
With file storage (the default), generation completes with a console warning and a comment in
`src/index.ts`: use an external database to preserve user data and dialog steps across function instances.

See the [flow format](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/json-format) for node types and generation rules.

## Performance

Benchmarks and their methodology are documented in
[BENCHMARKS](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/BENCHMARKS) and
[performance and guarantees](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/performance-and-guarantees).
The core benchmarks exclude network calls and database operations. Real application throughput depends on those
services and your own handlers; benchmark results are not a throughput guarantee for a deployed bot.

## Documentation

The English guides are machine-translated from Russian. Generated API pages still contain Russian JSDoc comments.
The English README is maintained separately.

- [Getting started](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/getting-started)
- [Guide](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/GUIDE)
- [Recipes](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/recipes)
- [API reference](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/api-reference)
- [Platform integration](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/platform-integration)
- [Configuration and security](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/configuration)
- [HTTP client](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/http-client)
- [Middleware](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/middleware)
- [Testing](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/testing)
- [Deployment](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/deployment)
- [Diagnostics](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/diagnostics)
- [Message history](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/message-history)
- [LLM connector](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/llm)
- [Performance and guarantees](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/performance-and-guarantees)
- [FAQ](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/FAQ)
- [Migration from 2.x to 3.x](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/migration-2x-to-3x)
- [Changelog (Russian)](https://github.com/max36895/umbot/blob/main/CHANGELOG.md)

The [Russian documentation](https://www.maxim-m.ru/docs/umbot/) is also available.

## License and support

[MIT](./LICENSE).

Questions and suggestions: [GitHub Issues](https://github.com/max36895/umbot/issues) or
[maximco36895@yandex.ru](mailto:maximco36895@yandex.ru).
The [Telegram group](https://t.me/mm_universal_bot) and
[channel](https://t.me/joinchat/AAAAAFM8AcuniLTwBLuNsw) are primarily in Russian.
