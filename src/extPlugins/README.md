# Дополнительные плагины `umbot/extPlugins`

`umbot/extPlugins` — отдельная точка входа для необязательных возможностей поверх публичного API. Импорт ничего не
включает: каждый плагин подключается явно через `bot.use(...)`, а ядро от этого модуля не зависит.

| Экспорт                         | Что делает                                                                  | Документация                                                                         |
| ------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `createMessageHistory(options)` | История входящих/исходящих: пагинация, retention, правки, сменное хранилище | [message-history.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) |
| `MemoryMessageHistoryStore`     | История в памяти с LRU по разговорам                                        | [message-history.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) |
| `DbMessageHistoryStore`         | История в подключённой БД; таблица `MessageHistory` создаётся лениво        | [message-history.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) |
| `MESSAGE_HISTORY_TABLE`         | Схема таблицы истории для миграций приложения (`ensureSchema`)              | [message-history.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) |
| `createLlmConnector(options)`   | LLM-агент: история, tools, гейт, allowlist, бюджет, отмена, повторы         | [llm.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm)                         |
| `LlmError`                      | Категории ошибок коннектора с нативной причиной                             | [llm.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm)                         |

## Почему отдельная точка входа

Основной `umbot/plugins` — адаптеры платформ и БД плюс небольшие готовые плагины. История и LLM не нужны большинству
ботов и не должны попадать в бандл или в API по умолчанию. `umbot/extPlugins`:

- не меняет поведение `Bot` без `bot.use`;
- не добавляет зависимостей (провайдер LLM и store истории — ваши адаптеры);
- не требует правок ядра: оба плагина работают на `bot.onTurn`, моделях БД и публичных типах.

## Пример

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { createLlmConnector, createMessageHistory, type ILlmProvider } from 'umbot/extPlugins';

// Провайдер — ваш адаптер к модели: достаточно метода complete(request).
declare const provider: ILlmProvider;

function installAssistant(bot: Bot): void {
    const history = createMessageHistory({ maxMessages: 50 });
    bot.use(history.plugin);

    const llm = createLlmConnector({
        provider,
        history,
        system: 'Ты — ассистент.',
    });
    bot.use(llm.plugin);

    bot.addCommand('ask', ['спроси'], async (_, ctx) => {
        ctx.text = await llm.reply(ctx);
    });
}

const token = process.env.TELEGRAM_TOKEN;
if (!token) {
    throw new Error('TELEGRAM_TOKEN не задан');
}

const bot = new Bot().use(new TelegramAdapter(token));
installAssistant(bot);
```

`installAssistant` сначала подключает историю, затем коннектор: коннектор читает
историю в момент запроса, поэтому плагин истории должен быть подключён раньше.
Без `bot.use(history.plugin)` вызов `reply()` завершится `BotUnsupportedError`,
а не соберёт контекст из одного текущего ввода.

Хранилище истории выбирается при подключении: DB-адаптер → `DbMessageHistoryStore`, иначе память процесса. Для
serverless оставьте `awaitWrites: true` (по умолчанию), чтобы запись успела до заморозки функции.
