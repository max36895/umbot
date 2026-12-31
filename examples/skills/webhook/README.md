# Пример: serverless-вебхук (`webhookEvent`)

Показывает путь запроса без собственного HTTP-сервера — для Yandex Cloud Functions,
AWS Lambda, Vercel и любого serverless-хостинга:

- **`bot.webhookEvent(body, headers, clientIp?, options?)`** принимает тело вебхука напрямую
  (строку, `Buffer` или объект) и возвращает HTTP-ответ `{ statusCode, headers?, body }`;
- разбор платформы, проверка подписи, дедупликация повторов и сохранение состояния —
  те же, что у `webhookHandle`;
- состояние между вызовами в демо хранится в памяти процесса: в реальной функции
  подключите DB-адаптер (FileAdapter в serverless не переживёт холодный старт).

Встроенный сервер (`bot.start`) показан в примере `game`; `webhookHandle` для Express —
в `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment`.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run webhook
```

Демо не читает stdin: обрабатывает два запроса Алисы и завершается. В консоли — статус
и тело ответа каждого вызова (`Привет из serverless-обработчика!`, затем `Я отвечаю...`).

## Ключевые места

- `webhookEvent` — единственный вызов, который нужен облачной функции; `statusCode` и
  `body` возвращаются хостингу как есть (`headers` содержит ingress-ack, если он был);
- третий аргумент — IP клиента: его читает middleware `ipFilter`;
- четвёртый аргумент `{ method, url }` включает ingress: `application/x-www-form-urlencoded`
  (Slack interactions), GET-challenge и проверку подписи по исходным байтам. Без него
  работает прежний JSON-путь;
- `data` принимает `Buffer` — для HMAC-подписи по исходным байтам (не по пересобранному JSON);
- ранний ack, batch и `splitDelivery` в `webhookEvent` не выполняются: после возврата
  serverless-процесс может быть заморожен.

Контракт и пример функции — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment`, раздел «Serverless»; сигнатура —
`https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference`.
