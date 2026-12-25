# Пример: собственный адаптер базы данных

Показывает, как реализовать свой адаптер БД (`DBAdapter` в папке `dbConnect`), наследуясь
от `BaseDbAdapter`, и подключить его через `bot.use(new DBAdapter())`.

Адаптер хранит таблицы в памяти процесса (`appContext.database.databaseInfo`), поэтому
реализованы все четыре операции контракта: `_select`, `_insert`, `_update`, `_remove`.
В примере подключён только `AlisaAdapter`, чтобы шаги и `userData` шли через ваш адаптер.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run user-db
```

> Консоль BotTest сама отправляет первое сообщение («Привет»).

Введите в консоли:

1. **`сохрани тест`** — контроллер пишет `userData.saved` и отвечает «Сохранено!»;
   запись уходит в вашу БД в конце запроса;
2. **`что сохранено`** — следующий запрос читает `userData` из адаптера и показывает
   сохранённое значение: проверены и запись, и чтение;
3. **`пока`** — выход.

## Ключевые места

- `DBAdapter extends BaseDbAdapter` — обязательные методы контракта; `isConnected()`
  возвращает `true`, потому что «соединение» с памятью всегда есть;
- `_insert`/`_update`/`_remove` защищены от ключей `__proto__`/`constructor`/`prototype`;
- `index.ts` — `bot.use(new DBAdapter())` до первого запроса; регистрация команды
  `что сохранено` после `initBotController`;
- контроллер `StandardController.action(..., isCommand, ...)` **обязан игнорировать
  команды** (`isCommand`), иначе ветка `default` перетрёт ответ, сформированный callback'ом.
  Это общее правило для любого контроллера рядом с `addCommand`.

Руководство по созданию DB-адаптера — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter`; контракт для внешних
SQL/Mongo-адаптеров — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec`.
