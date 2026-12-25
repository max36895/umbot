# Пример: инструменты тестирования (`replayConversation`, `runAdapterConformance`, `BotTest.simulate`)

Показывает три offline-инструмента из `umbot/test`, которые не требуют Jest и сети:

- **`replayConversation(bot, steps, { httpClient })`** — последовательно передаёт native-события
  платформы в `webhookEvent` обычного `Bot`. Работают реальные адаптер, формы, разговорное
  состояние и дедупликация: это не отдельный «тестовый режим», а тот же конвейер.
  `httpClient` обязателен и задаёт ответы API (реальный `fetch` передавать нельзя);
  `beforeStep`/`afterStep` — часы и проверки каждого шага;
- **`runAdapterConformance(suite)`** — набор сценариев контракта адаптера: обнаружение
  платформы, подпись, приватный/групповой запрос, служебные события, дедупликация, batch,
  ack-режимы, shutdown. Возвращает `{ passed, failed, skipped, capabilities }`;
  неприменимые сценарии попадают в `skipped`, а не в `passed`;
- **`BotTest.simulate(query, { withDetails: true, captureOutgoing: true })`** — один запрос
  с деталями (`text`, `tts`, `buttons`) и перехватом исходящих HTTP-вызовов; сеть не нужна,
  `httpClient` можно подменить.

Демо-сценарий: бот-кофейня с формой из двух полей, два актора в разных чатах и повторно
доставленный update (дедупликация). Адаптер — `TelegramAdapter`, HTTP замокан.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run testing
```

Демо не читает stdin. Ожидаемый вывод:

- шаги 1–4: приветствие, вопросы формы, `Заказ: кофе для Иван`;
- шаг 5: второй актор получает своё приветствие — состояние не смешивается;
- шаг 6: `исходящих 0` — повтор `update_id` отброшен дедупликацией;
- conformance: `failed: 0`, список `passed` и число `skipped` для неприменимых сценариев;
- simulate: `text: Отправлено`, число кнопок и перехваченные `sendMessage` (URL с токеном
  замаскирован).

## Ключевые места

- `steps` — `{ name, body, headers?, clientIp?, request? }`; `body` — исходный JSON платформы,
  идентификаторы и тексты только вымышленные;
- `httpClient` в replay — тот же контракт, что `appContext.httpClient`; его вызовы возвращаются
  в `result.outgoing` каждого шага (`url`, `method`, `headers`, `body`);
- `beforeStep`/`afterStep` могут быть асинхронными; ошибка в них сохраняет имя шага и причину;
  клиент восстанавливается в `finally`;
- для conformance передавайте `createAdapter` — kit создаёт новый экземпляр на сценарий
  и корректно вызывает `init`/`destroy`;
- `BotTest.simulate(..., { withDetails: true, captureOutgoing: true })` — более точечный
  инструмент для одного запроса; пример — последний раздел этого демо.

Подробности — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing`; готовый Jest-тест репозитория —
`tests/BotTest/replayConversation.test.ts`.
