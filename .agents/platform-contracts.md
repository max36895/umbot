# Проверенные контракты платформ umbot

Справочник для работы с адаптерами (`src/plugins/platforms/`), API-клиентами
(`src/plugins/platforms/API/`), `Request.ts` и приёмом вебхуков. Вынесен из `AGENTS.md`, чтобы
не грузиться в каждую сессию: **прочитай его перед любой правкой этих мест**. Матрица платформ
(лимит текста, кнопки, карточки, подпись вебхука) и общие правила пути запроса остались в
`AGENTS.md`, раздел 9.

Факты ниже сверены с официальной документацией и проверены в работе. Меняешь контракт — сначала
перепроверь по источнику платформы и обнови этот файл тем же изменением.

## Сверено с официальной документацией (2026-12)

- **VK keyboard and text limits** — the chat keyboard (`"inline": false`, the kind umbot sends)
  accepts **up to 40 buttons in 10 rows of 5**; the inline keyboard (`"inline": true`) — up to
  10 buttons in 6 rows of 5. `label` is ≤40 characters; `payload` is ≤255 characters and must
  be a JSON string in braces; `vkpay` must be the only button in its row; a row with
  `location` may hold up to 2 buttons. `messages.send` takes a `message` of up to **9000**
  characters (the `attachment` string too); `messages.edit` — up to **4096**. umbot is
  stricter than the platform here: it shows only the first 10 buttons
  (`getCorrectButtons(buttons, 10)`), never sends inline keyboards, keeps
  location/vkpay/open_app alone in a row, and trims text to 4096 for both send and edit
  (`VK_MESSAGE_MAX_LENGTH`) — so a sent message always fits the edit limit. These are adapter
  caps, not platform limits: documents state both numbers (AGENTS.md §9,
  `platform-integration.md` → «Лимиты платформ»). After a callback-button press the client
  shows a progress indicator until `messages.sendMessageEventAnswer` arrives. Source:
  dev.vk.com `/ru/api/bots/development/keyboard`, `/keyboard/key-types`,
  `/keyboard/callback-keys`, `/ru/method/messages.send`, `/ru/method/messages.edit`, read in
  a browser on 2026-12-27 (the site is a JS app: `curl` and archived HTML return a stub).

## Сверено с официальной документацией (2026-11)

- **MAX webhook-secret** — имя заголовка `x-max-bot-api-secret` задаётся независимо от
  конфигурации. Проверка использует текущий `tokens.max_app.webhookSecret` на каждом запросе:
  загрузка `.env` или настройка секрета после `bot.use()` не требует повторного `init()`.
  При заданном секрете отсутствующий, пустой или неверный заголовок даёт 401 до обработчиков.
  Без секрета проверка выключена. Источник: [MAX POST /subscriptions](https://dev.max.ru/docs-api/methods/POST/subscriptions/).

- **Incoming attachments (platform adapters)** — Telegram: every incoming file
  carries a `file_id`; there is no direct URL in the payload. Download flow is
  `POST /bot<token>/getFile` with `{file_id}` → `result.file_path` →
  `GET /file/bot<token>/<file_path>`; Telegram serves files up to **20 MB** through this path
  (larger uploads are download-restricted for bots). Photo messages carry an array of sizes,
  each size has its own `file_id` — the largest size (by width×height) is the download target.
  Source: Telegram Bot API `getFile`, `ResponseParameters`.
  VK: webhook payload `object.message.attachments[]`; photo objects carry `sizes[]` with
  direct `url` (sizes sorted ascending; umbot picks the largest width) — download works
  without extra API calls. `audio_message`/`doc`/`video` do NOT carry URLs in the webhook
  payload — `messages.getById` is required to resolve them (umbot's `download()` returns
  `null` there). Source: VKCOM/vk-api-schema messages attachments (5.199).
  Viber: `picture`/`video`/`file` messages carry the direct URL in `media`. `file` carries
  `file_name` and `file_size` (bytes); `video` carries `duration` (ms) and no documented size
  (incoming `size` is not a callback field — outgoing `send_message` uses `size`). Source:
  Viber Bot API message callback parameters.
  MAX: webhook `message.body.attachments[]` with `{type, payload}`; the payload holds an upload
  `token` and sometimes a direct `url` — download works only via that `url`; token-based
  download needs the attachments API (not implemented). `file` attachments carry `filename`
  and `size` on the attachment level (not in `payload`); `message.body.attachments` may be a
  single object instead of an array. VK `doc` carries `title`/`size`/`ext` — `ext` is an
  extension, not a MIME type, so `mimeType` stays `null`.
- **Typing indicators** — Telegram `sendChatAction` takes `chat_id` + `action: 'typing'`
  and accepts `message_thread_id` (typing must appear in the same forum topic as the reply);
  the action lasts ~5 s or until the bot sends a message, so refreshes are the engine's job
  (`Bot.streaming` re-sends every 4 s), not the adapter's. VK `messages.setActivity` takes
  `peer_id` + `type: 'typing'` (same short lifetime). MAX shows typing via
  `POST /chats/{chatId}/actions` with body `{"action": "typing_on"}` (`SenderAction` enum:
  typing_on / sending_photo / sending_video / sending_audio / sending_file / mark_seen) —
  the path takes the CHAT id (`chat_id` from the webhook), not the user id. Viber has no
  typing endpoint — adapters answer `false`, `Bot.typing()` returns `false` without throwing.
  Source: Telegram Bot API `sendChatAction`, VK API `messages.setActivity` (vk-api-schema),
  TamTam/MAX bot-api schema.yaml (`/chats/{chatId}/actions`, `SenderAction`, `SimpleQueryResult`).
- **Ephemeral (hidden) messages** — Telegram Bot API 10.2 (14.07.2026) added them with
  top-level `receiver_user_id` / `callback_query_id` parameters on send methods. 10.3 moved
  them into `EphemeralMessageParameters` (`ephemeral_message_parameters`, also
  `replace_callback_query_message`); 10.4 allowed `callback_query_id` without
  `receiver_user_id` for callback replies and made `receiver_user_id` optional. 10.5 has no
  ephemeral-message changes. The returned `Message` has `message_id = 0` and
  `ephemeral_message_id`; edit/delete use `editEphemeralMessageText` /
  `deleteEphemeralMessage`. umbot implements `sendEphemeral` for text and inline keyboards
  only: media groups and sounds cannot be sent ephemeral by that API, so with the
  synchronous `platformOptions.ephemeral` flag they are refused (`sendFailed`) instead of
  going public. VK/MAX/Viber have no native hidden-message API. `Bot.ephemeral()` throws
  `BotUnsupportedError` without the capability — the hidden reply is never silently
  downgraded to a public message. On the synchronous reply path a controller-set
  `platformOptions.ephemeral` flag with no adapter capability logs a warning once per
  platform and answers publicly, because the webhook must return a valid body.
  Source: Telegram Bot API 10.2–10.5 changelog, `EphemeralMessageParameters`.
- **Telegram message addressing** — `message_thread_id` and `reply_parameters` (JSON ReplyParameters) are valid
  on `sendMessage`, `sendPhoto`, `sendDocument` (multipart fields too), `sendAudio`,
  `sendVideo`, `sendMediaGroup` and `sendChatAction` (`message_thread_id` only). The API
  facade (`controller.api.*`) and `sendDocument(ctx, file)` inherit the current request's
  topic and quote; `editMessage` without text uses `editMessageReplyMarkup` because
  `editMessageText` requires `text`/`rich_message`.
- **Viber message token** — `send_message` returns a numeric `message_token`; Umbot preserves
  tokens outside the safe integer range as exact decimal strings. The adapter exposes the token
  via `getSentMessageId`, so `bot.sendTo()` yields a message ref. Viber has no
  edit/delete message API.
- **MAX message lifecycle** — edit is `PUT /messages?message_id=<mid>` (body: `NewMessageBody`),
  delete is `DELETE /messages?message_id=<mid>`; both are addressed by the string `mid`
  (`body.mid`), NOT by the numeric `seq` — `Max/Adapter.ts` puts `mid` into `controller.messageId`
  for exactly this reason. Source: tamtam-bot-api-schema (schema.yaml, `/messages` PUT/DELETE
  operations). Reply on MAX is `link: { type: 'reply', mid }` in `NewMessageBody` (there is no
  `reply_to` field); `bot.replyTo` passes the target mid there. Source: MAX POST /messages `link`.
- **VK message lifecycle** — `IMessageRef.messageIdScope` distinguishes platform IDs (default)
  and conversation IDs (`message_event.conversation_message_id`). `messages.edit` takes
  `message_id` or `cmid`; `messages.delete` takes `message_ids` or `cmids` with `peer_id` and
  `delete_for_all: 1`. The wrapper edits text only; the platform also supports attachments
  and keyboards. Delete checks the requested item (`response: 1`); legacy ID maps are accepted.
  `VkRequest.call` unwraps `response`, so sent ID extraction accepts numbers/arrays and envelopes.
  Reply uses `reply_to` for a global `message_id`; for a conversation ID it uses
  `forward: { peer_id, conversation_message_ids: [cmid], is_reply: true }` (VK supports no
  `reply_to` with cmid). `show_snackbar` text in `messages.sendMessageEventAnswer` is limited
  to 90 characters; `controller.api.answerCallback()` truncates it with `Text.resize`.
  Source: VKCOM/vk-api-schema messages methods, objects and responses (5.199).
- **Telegram threads** — `message.message_thread_id` is present on every message in a forum chat
  (`chat.is_forum`, including the General topic with id 1) and absent in regular chats; sending
  to a topic requires `message_thread_id` in the params. The adapter forwards `controller.threadId`
  for text, webhook-reply, photo/media groups, audio and voice messages; edit/delete use message ID.
- **Telegram reply** — `reply_parameters` is a JSON-serialized ReplyParameters object for send methods; edit methods cannot change the reply target;
  used by `bot.replyTo` via `platformOptions.replyToMessageId`.

## Сверено с официальной документацией (2026-08)

- **Alisa cards** — the docs do NOT mark `image_id` as required in `ItemsList` or
  `ImageGallery` items (there is no "Обязательный" column at all), and a text-only item
  is a working, field-tested scenario. Do not silently drop items without an image.
  `ItemsList` holds 1–5 items, `ImageGallery` 1–10 (the card spec page says 1–10; the
  response-format overview page still says 1–7 — the spec page is treated as authoritative). Limits: `header.text`/`footer.text` 64,
  `items[].title` 128, `items[].description` 256, `BigImage.description` 1024,
  `button.text` 64, `button.url` 1024 bytes, `button.payload` 4096 bytes.
  `response.text` MAY be empty — but only when `tts` is filled.
  ⚠️ When reading these docs through a summarising tool, verify field-by-field: the
  summariser has reported "Required" for fields the page never marks as required.
- **Viber rich_media / keyboard** — сетка `rich_media` — `ButtonsGroupColumns` (1–6, default 6) ×
  `ButtonsGroupRows` (1–7, default 7) = 42 ячейки; кнопка `Columns`/`Rows` — её span в сетке, а не
  число карточек. `keyboard` — 6 колонок на строку и до 24 рядов (144 ячейки); `Columns` кнопки
  1–6 (default 6), `Rows` 1–2 (1–7 для rich_media). Адаптер ограничивает keyboard 24 рядами
  (с учётом `Rows` кнопки), карточку rich_media — 7 рядами; лишние ряды отбрасываются с
  предупреждением. Тело запроса ≤30 КБ: если клавиатура вместе с текстом не влезает, последние
  ряды урезаются с предупреждением, чтобы сообщение ушло. `webhook`-событие при `set_webhook`
  должно получить HTTP 200, иначе вебхук не зарегистрируется. Текст ≤7000.
  Source: [Viber REST Bot API](https://developers.viber.com/docs/api/rest-bot-api/),
  [Keyboards](https://developers.viber.com/docs/tools/keyboards/) (сверено 2026-12-16).
- **MAX** — auth is `Authorization: <token>` for outgoing API requests (query-param tokens are no longer supported); the incoming webhook is verified by the `x-max-bot-api-secret` header (`secret` adapter option, `signatureName` in `Max/Adapter.ts`). Do not confuse the two mechanisms.
  `Content-Type` is required for requests with a body. Up to 12 attachments per message,
  keyboard up to 30 rows / 7 buttons per row (3 for link/open_app/geo/contact): с `buttons.row()`
  до 210 кнопок, без `row()` каждая кнопка — отдельный ряд, поэтому до 30 кнопок. Адаптер
  ограничивает keyboard 30 рядами после раскладки и отбрасывает лишние ряды с предупреждением.
  Max 2 callback-ответа в секунду на диалог; отправка в один диалог — не чаще 1 сообщения
  в 500 мс (очередь в `MaxRequest`; таймеры паузы держат процесс — без `unref()`, иначе
  cron-скрипт без сервера завершался бы до отправки).
- **VK** — `users.get` документирует только `user_ids` (список через запятую);
  legacy-алиас `user_id` не использовать. У vkpay-кнопки `hash` находится внутри
  `action`, а не на верхнем уровне объекта кнопки; `hash: null` отклоняет всю
  клавиатуру (ошибка 100). `keyboard` и `template` взаимоисключающи;
  `random_id` — int32. Тело запроса к API — `x-www-form-urlencoded`.
- **Telegram** — `inline_keyboard` — массив массивов; `callback_data` 1–64 байта;
  строковые payload вида `#t0`–`#t39` получают префикс `#umbot:`. Для служебного токена текстовой кнопки `payload` равен `null`.
  `url` и `callback_data` взаимоисключающи в одной кнопке. `sendMediaGroup` принимает
  2–10 элементов (одиночное фото — через `sendPhoto`). Upload-операции
  (sendPhoto/sendAudio/sendMediaGroup) требуют таймаут ~30 с, обычные методы — ~5 с.
- **Marusia** — custom skills were shut down by VK on 2024-12-20 and the protocol docs were removed
  from dev.vk.com; the format was checked against the archived copy. Response requires `session`
  (echo) and a NON-empty `text` (unlike Alisa). Cards: `BigImage {type, image_id:int}`,
  `ItemsList {type, items:[{image_id:int}]}` (1–5 items; the adapter's gallery uses the same type
  and limit), `MiniApp`, `Link` — no ImageGallery, no titles/buttons.
  Buttons: only `title`/`url`/`payload` (payload is a JSON object).
  `x-marusia-signature` is used by `MarusiaAdapter.isPlatformOnQuery` ONLY to detect the platform.
  Signature verification is OPT-IN via `marusia_verify_signature: true`: the header must be
  HMAC-SHA256 over the RAW body with `tokens.marusia.webhookSecret` as the key (timing-safe).
  The exact algorithm is NOT verifiable offline (docs removed) — the developer must confirm the
  format against their skill before enabling. The key lives in a SEPARATE `webhookSecret` field:
  `tokens.marusia.token` is the MEDIA upload token — HMAC over it would reject every real request.
  With verification enabled, requests are rejected while the key is missing.
  Without the option requests are accepted unauthenticated (documented legacy behavior; the
  start warning lists marusia among insecure platforms).
- **Alisa ButtonPressed** — the request has NO `command`/`original_utterance`, only `payload` and
  `nlu.tokens`; button `payload` in the response must be a JSON object (strings are wrapped into
  `{command}`). Health-check `ping` must be answered with a full valid response (`end_session` required).
- **SmartApp** — `server_action` is `{action_id, parameters}` (`{type, payload}` is deprecated);
  `payload.items` is required in ANSWER_TO_USER; `pronounceText` has no documented length limit.
- **Telegram voice** — synthesized OGG/Opus goes via `sendVoice`; `sendAudio` accepts only MP3/M4A.
- **MAX bot_started** — carries `payload` (deep-link) and must be answered (welcome), not skipped.
- **MAX bot_added/bot_removed** — since 10.12.2026 no `user` object (channel scenarios). The adapter
  acks them as service events (`sendInInit: 'ok'`) and must not rely on `user`; the delivery-dedup key
  takes `chat_id` first (before `user`), so both events stay deduplicated without it.
- **Deep-link parameters** (all mapped to the `start` event, parameter in `controller.payload`):
  Telegram — the text `/start <param>` (`/start@bot <param>` in groups; when the bot username is known —
  option `telegram_bot_username` or `getMe` at polling start — a `/start@<other>` command is NOT a start
  event); VK — `message.ref` /
  `message.ref_source` of the message sent after following `vk.me/<club>?ref=` (verified by the
  docs and client libraries, not on the live API); Viber — `context` of `conversation_started`
  (absent unless the link has `&context=`).
- **Outgoing rate limits** (`sendLimit`, applied only to `bot.send()` / `bot.broadcast()`): Telegram ~30
  messages/s to different users and ~1/s per chat (Bots FAQ; per-chat limit is not queued — one 429 retry
  ≤5 s); VK community-token methods 20 requests/s (error 6 otherwise); MAX Bot API 30 rps plus the existing
  500 ms per-dialog queue; Viber has no documented limit (`sendLimit = null`).
- **MAX callback payload** — `callback.payload` is a string: an object button payload arrives as
  JSON and is parsed with `tryParse`, like Telegram `callback_data` and VK `payload`.
- **MAX buttons** — per the official SDK (`@maxhub/max-bot-api`): `quick` exists only on
  `request_geo_location`, `contact_id`/`web_app` only on `open_app`, `payload` on
  `callback`/`clipboard`/`open_app` (never on `link`). `intent` is absent from current docs and
  SDK (TamTam legacy) and is sent only for `callback`.
- **VK uploads** — photos (`photos.getMessagesUploadServer`) must be uploaded in the multipart
  field `photo` on the legacy server. With a community token VK returns a `v2/bulk_upload` URL:
  the multipart field is `file1` and the response is `{files: {file1: {sha, secret}}, hash, server}`
  with no `photo`; `VkRequest.upload` normalizes `sha_secret` into `photo` for
  `photos.saveMessagesPhoto` (official message-photo docs still show the legacy format).
  VK API errors 6/9 (rate limit / flood) are retried once by `VkRequest` with a short pause;
  retrying is safe because VK rejected the request. Documents/voice upload in `file`.
  `docs.save` returns `{type, doc | audio_message}` —
  ids live in the nested object. Carousel elements must share one structure (same button count)
  and the message text is mandatory with a carousel. A photo or voice cache miss burns 2 extra
  `api.vk.com` slots (getMessagesUploadServer + save; the multipart POST goes to the upload
  server, not the API) — `Vk/Card.ts` and `Vk/Sound.ts` reserve them via
  `pUtils.consumeUploadRate(controller, T_VK, 2)` so media broadcasts respect the shared
  20 rps token limit.
- **MAX uploads** — the upload-server response for `audio`/`video` is `retval` (not JSON); their
  token comes from the `POST /uploads` step. Never cache the one-time upload `url` as a token.
  A message sent right after an upload may be rejected with `attachment.not.ready` — `MaxRequest`
  retries it (0.5/1/2 s). `POST /answers` with `message` REPLACES the message with the pressed
  button; an empty `{}` is rejected with `400 proto.payload` (`message` or `notification` required).
  The adapter replies via `POST /messages` without a separate `/answers` call unless
  `max_callback_edit_message: true`. A manual `controller.api.answerCallback()` marks the callback
  answered, so in edit mode the auto-reply falls back to `POST /messages` instead of a second
  `/answers`. Empty `MaxRequest.answerCallback` returns `null` with a warning
  without an API call. An image/audio cache miss is 1 extra Bot API call
  (`POST /uploads`) — `Max/Card.ts` and `Max/Sound.ts` reserve it via
  `pUtils.consumeUploadRate(controller, T_MAX_APP, 1)`.
- **SpeechKit TTS** — body `application/x-www-form-urlencoded`, auth `Api-Key <key>` or
  `Bearer <IAM>`; the `OAuth` scheme belongs to the Dialogs API only.
- **Telegram button `style`** — only `danger`, `success`, `primary`.
- **Viber welcome** — `conversation_started` grants one welcome message before subscribe: send it as
  a regular `send_message` with mandatory `receiver` (`user.id`) within 5 minutes of the callback;
  the webhook response is only `200 ok`. Do not send text + rich_media as separate messages (one
  welcome message only); cards/sounds are dropped with a warning. In proactive `bot.send()` the same
  `send_message` is used, and a rejection turns into `send()` === false. `conversation_started`
  carries `message_token` and is deduplicated like `message`.
- **Viber callbacks** — `subscribed` and `conversation_started` carry `user` with `id`; `unsubscribed`
  carries top-level `user_id` with no `user`; official payloads include `message_token`.
- **Viber** — тело исходящего запроса к API ограничено 30 КБ (проверяется в
  `ViberRequest.call()`); при переполнении по вине клавиатуры `ViberRequest` урезает последние
  ряды с предупреждением, чтобы текст сообщения не терялся. `rich_media` требует `min_api_version >= 7`.
  Bot API не поддерживает цитирование сообщений: `bot.replyTo` отправляет обычное сообщение и
  один раз пишет предупреждение; поля цитирования в `send_message` нет.
  `ViberRequest.sendMessage` не отправляет `type=text` с пустым или пробельным `text` и возвращает
  `null` с предупреждением до запроса; адаптер на приветствии отвечает `'ok'`.
  `ViberRequest.buildWelcomeMessage` — устаревший публичный сборщик тела без `receiver` (не
  используется адаптером; Viber не принимает приветствие телом ответа вебхука).
- **MAX обработка пустого текста** — `MaxRequest.#buildMessage` считает пустой и пробельный
  текст отсутствием текста (`text?.trim()`): без вложений/клавиатуры запрос не уходит (`null`
  с предупреждением), с ними сообщение уходит без поля `text`. Так же работают `messagesEdit`
  и `answerCallback`.
- **Long polling** (`getUpdates` адаптеров, `bot.startPolling()`):
  Telegram `getUpdates` — `timeout` 25 с, `offset` = последний `update_id` + 1; 409 — активен вебхук или другой
  процесс читает обновления, 401/404 — неверный токен (polling останавливается). Вебхук снимается только явной
  опцией `telegram_delete_webhook` — токен может принадлежать production-боту. При старте сеанса один раз
  вызывается `getMe` — username нужен, чтобы отличать `/start@<этот бот>` от команды другому боту. MAX `GET /updates` — `timeout`
  0–90 с (берём 30), `limit` 1–1000, `marker` из ответа передаётся в следующий запрос, `Authorization: <token>`;
  MAX называет polling средством разработки, для продакшена — вебхук. VK Bots Long Poll — `groups.getById`
  (ответ с 5.139 — `{groups: [...]}`, раньше — массив) → `groups.getLongPollServer(group_id)` → `{server, key, ts}`
  → `GET {server}?act=a_check&key&ts&wait=25`; события в формате Callback API без `secret`. `failed: 1` — взять
  новый `ts`, `2` — новый ключ с прежним `ts`, `3` — новые ключ и `ts`. Long Poll включается в настройках
  сообщества. Запрос long polling держим дольше ожидания платформы на `POLLING_REQUEST_MARGIN` (10 с).
- **Request (общее)** — `_getOptions()` возвращает `undefined` при ошибке attach-файла:
  перед `fetch` обязательно проверять результат, иначе уходит паразитный GET-запрос.
  `Request.send()` сбрасывает `attach/post/get/customRequest` после каждого вызова —
  инстанс переиспользуется.

## Нюансы адаптеров, которые бьют в проде (не нарушения контракта)

Общие правила пути запроса — HTTP 200 на любое неизвестное событие и `user_id` без подписи как
данные атакующего — в `AGENTS.md`, раздел 9. Здесь — то, что касается только адаптеров.

- `Card.getCards(cardProcessing, controller)` возвращает результат `cardProcessing` как есть. У Telegram, VK, Алисы, Маруси и MAX процессоры асинхронные — их вызов обязан быть с `await`; у Viber и SmartApp — синхронные, и лишний `await` там не нужен. При добавлении платформы сначала определи, async ли твой `cardProcessing`, и не копируй вызов из чужого адаптера.
- `getDeliveryId(query)` (дедупликация повторов вебхука) обязан возвращать `null` для событий, ответ на которые несёт содержимое и не может быть воспроизведён из дедупликации (VK `confirmation`, Viber `webhook`): повтор подтверждается пустым `ok`. `conversation_started` Viber дедуплицируется по `event`/`message_token`/`timestamp`, как `message`: приветствие отправляется через REST, повтор не должен отправить его второй раз. Telegram `telegram_webhook_reply` дедуплицируется по `update_id` — ядро сохраняет ответ и отдаёт его повтору. У MAX нет ID обновления — ключ собирается из `update_type`, `timestamp` и объекта (`mid` одного сообщения приходит и в `message_created`, и в `message_edited`). Без идентификатора объекта MAX возвращает `null`, чтобы не склеить разные события. При включённой подписи вебхука ядро использует ID как ключ без хэша тела — ID обязан однозначно определять доставку.
- Доступ к `button.options` в адаптерах — только через `?.` (или `?? {}`): компонент `Buttons` всегда задаёт `options`, но кнопка может прийти объектом, собранным вручную вне компонента (JS-потребители, тесты). Образец — Telegram/VK/Max/Viber.
- `setQueryData`/`getContent` не объявляются `async`, если внутри нечего ждать: возвращай значение, а промис — только при сетевом вызове (VK: имя из кэша — синхронно, запрос `users.get` — промисом; `getContent` без автоответа — `'ok'` сразу). Каждый лишний async-метод — аллокации на каждом запросе.
- Подпись в теле запроса (как `secret` у VK) проверяй по третьему аргументу `isCorrectQuery(query, headers, parsedQuery)` — тело уже разобрано ядром; повторный `JSON.parse` на каждом запросе не нужен.
- VK `confirmation` без `secret_key` (`isSignatureCheckEnabled() === false`) возвращает `confirmation_token` любому, кто знает URL. Это осознанное поведение: вернуть `ok` вместо токена или требовать секрет безусловно — сломать первичную настройку Callback API. Адаптер один раз пишет предупреждение; в продакшене `secret_key` обязателен.

## Диагностика адаптеров

Диагностика включается явно через diagnostics.enabled. Не меняет форматы API и HTTP-ответы.
checkSendResult отмечает responseSent; ветка без содержимого может выставить emptyResponse.
Оба поля platformOptions опциональны. Контракт и политика данных — src/docs/diagnostics.md.

## Редиректы загрузки вложений

downloadAttachmentFile проверяет каждый Location общей политикой Request: host:port, без userinfo и понижения HTTPS, максимум три перехода с одним сигналом тайм-аута. По умолчанию допустим исходный хост; дополнительные цели задаёт IAttachmentDownloadOptions.allowRedirectHosts. На другой origin снимаются Authorization, Cookie, Proxy-Authorization и Referer. Встроенный транспорт дополнительно проверяет адреса, полученные из DNS, перед каждым соединением, включая разрешённые редиректы. Telegram-файлы и URL исходящих документов используют redirect:error и не переходят даже на allowlist-хост. Это политика umbot; CDN других платформ не получают неограниченный follow.

- **MAX message identity** — `message_edited` reads sender, recipient and body from `message`, as `message_created` does. Callbacks retain `message.body.mid`; missing mid on a message means null, never seq or zero. The service event `bot_started` uses `messageId = 0` to trigger the welcome intent.
- **MAX empty message_created** — MAX sometimes sends `message_created` without `message` (observed
  for voice messages). The adapter must acknowledge it with 200 and log a warning; a 4xx makes MAX
  retry the delivery. It must not run commands/handlers for such an update.
