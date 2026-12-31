# umbot

**English** | [Русский](https://www.maxim-m.ru/docs/umbot/)

A TypeScript framework for chatbots and voice skills. Write your conversation logic once and connect it to
Telegram, VK, MAX, Viber, Yandex Alice, Sber Salute, or Marusia through adapters. Existing Marusia skills
are supported by a built-in adapter.

[![npm version](https://badge.fury.io/js/umbot.svg)](https://www.npmjs.com/package/umbot)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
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

The last line is `Hello from umbot!`: it is printed by `console.log(ctx.text)` in the handler. For Telegram, `simulate()` returns `'ok'`; pass `{ userId: '12345', withDetails: true }` to read the reply text from `details.text`. To see the same flow in Telegram, continue with the TypeScript project below.

For the 3.2 API, try [connecting one AI agent to Telegram and Viber](https://github.com/max36895/umbot/blob/v-3.2.0/examples/skills/agentBridge/README.md)
with a read-only tool and isolated conversation history, without API keys.

### 2. Run your bot in Telegram

Create a test bot with [@BotFather](https://t.me/BotFather) using `/newbot`. Keep the token and the bot link from the reply.
See the [Telegram tutorial](https://core.telegram.org/bots/tutorial#obtain-your-bot-token) for the full setup.

The CLI runs on Node.js 20.20.2 or later; the generated project requires Node.js 24 or later (`engines`), so generate a minimal TypeScript project and install its dependencies.

```bash
npx umbot create echo --minimal
cd echo
npm install
```

Set `TELEGRAM_TOKEN` in the generated `.env` in the `echo` project root.

```dotenv
TELEGRAM_TOKEN=paste_your_token_here
```

The generated `.gitignore` excludes `.env` to keep the token out of version control.

Replace the contents of `src/index.ts` with the bot code below.

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new Bot().setAppConfig({ env: './.env' }).use(new TelegramAdapter());

bot.addCommand('hello', [/^\/start(?:\s|$)/, /^hello$/], (_, ctx) => {
    ctx.text = 'Hello! Send me a message and I will repeat it.';
});

bot.addCommand('*', [], (_, ctx) => {
    ctx.text = `You said: ${ctx.originalUserCommand ?? ''}`;
});

bot.startPolling().catch(() => {
    console.error('Could not start polling. Check the bot configuration and logs.');
    process.exitCode = 1;
});
```

Build and run from the `echo` project root.

```bash
npm run build
npm start
```

Open your bot and send `/start` or `hello`. It replies `Hello! Send me a message and I will repeat it.`
Send `Mixed Case` to get `You said: Mixed Case`. Stop the bot with **Ctrl+C**.

Long polling needs no public URL. Use a test bot with no active webhook or other polling process.
See the [getting started guide](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/getting-started)
for webhook setup and diagnostics.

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
Webhook verification depends on the platform. Yandex Alice and Sber Salute (SmartApp) send unsigned webhooks.
See [webhook setup](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/configuration) before exposing private data or privileged actions.
You can test conversation logic offline with `BotTest`.

Use `controller.api` to send media and answer callbacks on supported platforms.
`bot.editMessage()` supports Telegram, VK, and MAX. Polls, payments, and other platform-specific
operations go through platform API clients such as `TelegramRequest`, `VkRequest`,
`MaxRequest`, and `ViberRequest` from `umbot/plugins`. Each client also provides a generic `call(method)` method.
Some voice-platform directives require extending the relevant adapter.

See [platform integration](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/platform-integration)
for supported events, configuration, and limitations.

## Ecosystem

Extensions connect through `bot.use()`.

| Package                                                                    | Purpose                                                                        |
| :------------------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)       | Relational databases through Knex.js: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL |
| [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)         | Yandex Database storage for skills and bots, including Yandex Cloud Functions  |
| [umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter)     | Redis: shared user state and media tokens for multi-instance bots              |
| [umbot-wechat-adapter](https://github.com/max36895/umbot-wechat-adapter)   | WeChat Official Account (Weixin)                                               |
| [umbot-slack-adapter](https://github.com/max36895/umbot-slack-adapter)     | Slack adapter                                                                  |
| [umbot-discord-adapter](https://github.com/max36895/umbot-discord-adapter) | Discord: Gateway and Interactions, buttons, embeds, files                      |

Check npm availability and umbot compatibility before installing. Installation examples and coordination packages
for multiple bot instances are listed in the [extension registry](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/ecosystem).

## Developer tools

The CLI generates projects and scaffolds extensions:

```bash
npx umbot add platform MyPlatform
npx umbot add db MyDatabase
npx umbot add middleware myMiddleware
```

Generated platform adapters compile and include a test; implementing the actual platform API is left to you.
See the [platform adapter contract](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/adapter/platformAdapter)
and [database adapter contract](https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/adapter/external-db-adapter-spec).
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

For `http_request` actions, use the service's final HTTP(S) URL and configure any `HTTP_*` variables
that supply its address. The generated client keeps redirects as responses and limits response bodies to 5 MiB.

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
