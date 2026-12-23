# umbot

**English** | [Русский](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/README.ru)

A TypeScript framework for chatbots and voice skills. Write your conversation logic once and connect it to
Telegram, VK, MAX, Viber, Yandex Alice, Sber Salute, or Marusia through adapters. Existing Marusia skills
are supported by a built-in adapter.

[![npm version](https://badge.fury.io/js/umbot.svg)](https://www.npmjs.com/package/umbot)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue)](https://www.typescriptlang.org/)

[English documentation](https://www.maxim-m.ru/docs/umbot/en/) ·
[Examples](https://github.com/max36895/umbot/tree/main/examples) ·
[Issues](https://github.com/max36895/umbot/issues)

## Quick start

### 1. Try the local simulation

With Node.js 20.20.2 or later, paste the entire block into a terminal in an empty directory.
This runs a local Telegram simulation without an account, token, or server.

```bash
npm init -y
npm install umbot
node -e "
const { BotTest } = require('umbot/test');
const { TelegramAdapter } = require('umbot/plugins');

const bot = new BotTest().use(new TelegramAdapter());
bot.addCommand('hello', ['hello'], (_, ctx) => {
    ctx.text = 'Hello from umbot!';
    console.log(ctx.text);
});

bot.simulate('hello', { userId: '12345' })
    .finally(() => bot.close())
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
"
```

The last line is `Hello from umbot!`. The simulator gives your handler a Telegram message and
prints the reply set by the handler. To see the same flow in Telegram, continue with the TypeScript project below.

### 2. Run your bot in Telegram

**Create a bot and get its token.** Open [@BotFather](https://t.me/BotFather) in Telegram, press **Start**, and send
`/newbot`. Follow the prompts: choose a display name, then an available username ending in `bot`, such as
`my_umbot_echo_bot`. BotFather sends you a token and a link to your new bot. Keep both for the next steps.
The token controls your bot; treat it like a password. See the [official Telegram tutorial](https://core.telegram.org/bots/tutorial#obtain-your-bot-token).

**Generate a TypeScript project.** With Node.js 24 or later (required by the generated project), open a terminal in the parent folder where you want to create the project.

```bash
npx umbot create echo --minimal
cd echo
npm install
```

The `--minimal` flag keeps the bot logic in a single `src/index.ts` without generating controller files.

If `create --force` cannot write `.env`, the CLI restores the project files it replaced and removes the files it created.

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

const bot = new Bot().setAppConfig({ env: './.env' }).use(new TelegramAdapter());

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

`setAppConfig` reads `TELEGRAM_TOKEN` from `.env` into the bot configuration. The adapter uses that configuration. This example uses command callbacks;
for larger bots, you can use controller classes instead.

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

**The shared API covers common conversation features.** Sending media and answering callbacks go through
`controller.api`; message editing uses `bot.editMessage()`. Polls, payments, and other platform-specific
operations go through platform API clients such as `TelegramRequest`, `VkRequest`,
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
| [umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter)   | Redis: shared user state and media tokens for multi-instance bots              |
| [umbot-wechat-adapter](https://github.com/max36895/umbot-wechat-adapter) | WeChat Official Account (Weixin)                                               |
| [umbot-slack-adapter](https://github.com/max36895/umbot-slack-adapter)   | Slack adapter                                                                  |

The full registry — versions, umbot compatibility, conformance status and the process for adding a package — is in the
[ecosystem and plugin registry](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/ecosystem).
The Slack and Redis adapters and the coordination packages live in separate repositories and are published to
npm separately from `umbot`; check npm before installing. Coordination between replicas is provided by
[umbot-redis-coordination](https://github.com/max36895/umbot-redis-coordination) (Redis) and
[umbot-db-coordination](https://github.com/max36895/umbot-db-coordination) (PostgreSQL/MySQL/MariaDB/SQLite via
Knex).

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
folder containing the downloaded file. For an export named `flow.json`, validate the scenario first, then generate the project:

```bash
npx umbot validate flow.json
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
- [Migration from Telegraf, grammY, vk-io, yandex-dialogs-sdk](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/migration-from-frameworks)
- [Changelog (Russian)](https://github.com/max36895/umbot/blob/main/CHANGELOG.md)

The [Russian documentation](https://www.maxim-m.ru/docs/umbot/) is also available.

## License and support

[MIT](./LICENSE).

Questions and suggestions: [GitHub Issues](https://github.com/max36895/umbot/issues) or
[maximco36895@yandex.ru](mailto:maximco36895@yandex.ru).
The [Telegram group](https://t.me/mm_universal_bot) and
[channel](https://t.me/joinchat/AAAAAFM8AcuniLTwBLuNsw) are primarily in Russian.
