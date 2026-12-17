# Пример: история и LLM-агент

Показывает `umbot/extPlugins` без сети:

- `createMessageHistory` + `MemoryMessageHistoryStore` записывают входящие **и ответы** бота
  (запись доставленного ответа — стадия `afterSave` плагина);
- `createLlmConnector` собирает контекст из истории, вызывает mock-провайдера;
- инструмент `weather` демонстрирует tool-цикл: модель запрашивает погоду, коннектор выполняет
  инструмент и отправляет результат обратно модели;
- команда `история` печатает последние записи — видно и `user:`, и `assistant:`.

Демо-платформа та же, что в `streaming`: она не ходит в сеть, поэтому ответ считается
доставленным, и история получает assistant-записи.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run llm-agent
```

> Консоль BotTest сама отправляет первое сообщение («Привет»).

Введите в консоли:

1. **`спроси привет`** — mock-модель отвечает «Эхо модели: …»; контекст берётся из истории;
2. **`погода`** — tool-цикл: провайдер просит инструмент `weather`, коннектор выполняет его
   и отдаёт результат обратно модели;
3. **`история`** — последние записи с ролями `user`/`assistant`;
4. **`пока`** — выход.

> `спроси` зарегистрирована раньше `привет`: побеждает первая зарегистрированная команда,
> поэтому «спроси привет» уходит в `спроси`, а не в welcome по слову «привет». Для своего
> бота это правило стоит учитывать: специфичные команды регистрируйте раньше общих.

## Ключевые места

- `createMessageHistory({ store, maxMessages, trimEvery })` + `bot.use(history.plugin)` —
  история хранится отдельно от `userData`, не смешивает платформы/чаты/треды;
- `history.list(ctx, { limit })` — страница сообщений; `latest`, `append`, `flush`, retention
  (`maxAgeMs`, `maxTextChars`) — в `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history`;
- `createLlmConnector({ provider, history, system, tools, timeoutMs, typing })` — контекст,
  tool-цикл, общий дедлайн, повторы и `LlmError`;
- `provider.complete(request)` — единственный метод провайдера: адаптер к OpenAI/Anthropic/
  локальной модели пишется поверх него, без AI SDK;
- для постоянного хранения замените `MemoryMessageHistoryStore` на `DbMessageHistoryStore`
  (таблица `MessageHistory` создаётся лениво) или свой `IMessageHistoryStore`.

Реальный провайдер и постоянное хранилище — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm` и `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history`.
