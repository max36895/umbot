# Пример: проактивные сообщения (`send`, `broadcast`, `ephemeral`)

Показывает отправку без входящего запроса — напоминания, рассылки, скрытые ответы:

- **`bot.send(userId, message, platform)`** — личное сообщение конкретному пользователю;
- **`bot.broadcast(recipients, message, platform, { onResult })`** — одно сообщение многим,
  темп держит лимит адаптера (`sendLimit`), результат — `{ sent, failed }`;
- **`bot.ephemeral(destination, message)`** — сообщение, видимое только получателю
  (capability `sendEphemeral` адаптера). Без capability метод бросает `BotUnsupportedError`:
  скрытый ответ не подменяется публичным.

Адресация чата/треда и правка доставленного сообщения — в примере `addressing`
(`sendTo`/`replyTo`/`editMessage`/`deleteMessage`).

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run broadcast
```

> Консоль BotTest сама отправляет первое сообщение («Привет»).

Введите в консоли:

1. **`рассылка`** — три получателя, в консоли видно каждую отправку (текст и подписи кнопок)
   и прогресс `onResult`;
2. **`личное`** — проактивное сообщение `user-42`;
3. **`скрыто`** — скрытое сообщение через `bot.ephemeral` (демо-адаптер печатает его
   отдельной строкой);
4. **`пока`** — выход.

## Ключевые места

- `DemoPlatform/DemoAdapter.ts` — «API» платформы: `getContent` печатает обычную отправку,
  `sendEphemeral` — скрытую; `sendLimit = null` отключает темп рассылки (`limit` — входящий
  rate limiter, на `bot.broadcast` не влияет);
- `message` — строка, `{ text, buttons }` или фабрика `(userId) => ...`; контроллер
  в фабрике создавайте заново на каждого получателя;
- `onResult(userId, ok)` — прогресс; ошибка в колбэке не прерывает рассылку;
- возврат `false`/`null` — платформа попыталась и отказала (причина в логе), исключение —
  неподдерживаемая операция (`BotUnsupportedError`).

Подробности — GUIDE, «Сообщения без входящего запроса»; сигнатуры —
`https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference`.
