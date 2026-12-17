# Пример: собственная платформа (кастомный адаптер)

Показывает, как добавить поддержку новой платформы через собственный адаптер
(`UserAdapter` в папке `UserTemplate`) и не менять бизнес-логику:

- адаптер наследуется от `BasePlatformAdapter` (из `umbot/plugins`) и подключается
  через `bot.use(new UserAdapter())`;
- `setQueryData` заполняет контроллер (`userId`, `chatId`, текст, `messageId`), `getContent`
  формирует ответ в формате «платформы»;
- кнопки и карточки конвертируются своими функциями (`buttonProcessing`, `cardProcessing`) —
  так же, как это делают встроенные адаптеры;
- состояние хранится в **локальном хранилище платформы**: адаптер реализует
  `isLocalStorage`/`getLocalStorage`, а ответ возвращает `store` — ядро не выводит
  предупреждение и не подключает БД.

Формат запроса/ответа демо-платформы печатается в консоль, поэтому адаптер работает
без токенов и сети.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run user-app
```

> Консоль BotTest сама отправляет первое сообщение («Привет»).

Введите в консоли:

1. **`список`** — карточка-галерея: адаптер собирает её своим `cardProcessing`
   (медиатокен `565656/78878` + текстовый элемент без картинки);
2. **`сохрани тест`** — `userData` уходит в `store` ответа; следующий запрос вернёт его
   в `requestObject.store`, и `getLocalStorage` прочитает состояние;
3. **`пока`** — выход.

## Ключевые места

- `platformName` и `chatId` — по ним ядро строит ключ разговора и адресацию;
- `isPlatformOnQuery` — как отличить запрос своей платформы в общем `webhookHandle`;
- `isLocalStorage() => true` + `getLocalStorage()` — состояние берётся из `store` запроса;
  `setLocalStorage` не нужен: демо возвращает данные в ответе;
- `getContent(controller)` — `buttons.getButtons(buttonProcessing)` и
  `card.getCards(cardProcessing, controller)`; cardProcessing учитывает и `imageDir`
  (URL/файл), и `imageToken` (уже загруженное медиа), а текстовый элемент без картинки
  остаётся в `items` — формат не сводится к массиву URL;
- `getSentMessageId`/`editMessage`/`sendTyping`/`sendEphemeral` — опциональные capability:
  добавьте их, если платформа их умеет (образцы — `streaming` и `addressing`).

Руководство — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter`; каркас нового адаптера генерирует
`npx umbot add platform`.
