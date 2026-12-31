# Пример: игра «Математика» (продакшн-запуск)

Игра на сложение и вычитание с сохранением состояния между запросами. Логика вынесена в контроллер `GameController`, команды задаются интентами в `config/skillGameParam.ts`. В `src/index.ts` подключён `FileAdapter`, а в `config/skillGameConfig.ts` включено `isLocalStorage: true`: состояние хранится в локальном хранилище платформы там, где оно есть (у Алисы — `session_state` запроса/ответа), а для чат-платформ — в `FileAdapter`.

В отличие от остальных примеров, здесь используется не консольный режим `BotTest`, а полноценный запуск HTTP-сервера через `bot.start('localhost', 3000)` — так приложение работает в продакшене.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run game
```

Приложение поднимет HTTP-сервер на `localhost:3000`. Чтобы подключить к нему реальную платформу (например, Алису), нужен публичный URL: разместите приложение на сервере или пробросьте локальный порт через туннель, и укажите полученный адрес в консоли разработчика платформы.

Проверить без платформы можно обычным `curl` (запрос в формате Алисы). У Алисы с
`isLocalStorage: true` состояние приходит в `state` и возвращается в `session_state`/
`user_state_update`, поэтому в следующем запросе передайте `state` из прошлого ответа:

```bash
# Первый запрос: start + команда «игра», состояние Алисы — объект с пустой session.
first=$(curl -s -X POST http://localhost:3000/ -H 'Content-Type: application/json' \
  --data '{"meta":{"client_id":"yandex.searchplugin.demo"},"state":{"session":{}},"session":{"message_id":0,"session_id":"s","skill_id":"demo","user_id":"u","new":true},"request":{"command":"игра","original_utterance":"игра","type":"SimpleUtterance"},"version":"1.0"}')
printf '%s\n' "$first"

# Второй запрос: node достаёт session_state из первого ответа, подставляет его
# в state.session и вычисляет ответ на случайный пример, чтобы игра продолжилась.
payload=$(node -e '
const response = JSON.parse(process.argv[1]);
const text = response.response?.text ?? "";
const match = /Сколько будет:\s*(\d+)\s*([+-])\s*(\d+)\s*=\s*\?/.exec(text);
const answer = match
  ? String(match[2] === "+" ? Number(match[1]) + Number(match[3]) : Number(match[1]) - Number(match[3]))
  : "7";
process.stdout.write(JSON.stringify({
  meta: { client_id: "yandex.searchplugin.demo" },
  state: { session: response.session_state ?? {} },
  session: { message_id: 1, session_id: "s", skill_id: "demo", user_id: "u", new: false },
  request: { command: answer, original_utterance: answer, type: "SimpleUtterance" },
  version: "1.0",
}));
' "$first")
curl -s -X POST http://localhost:3000/ -H 'Content-Type: application/json' --data "$payload"
```

Второй ответ начнётся с «Молодец! Это правильный ответ!» и нового примера — состояние игры
из первого ответа сохранилось. Если передать `state.session` пустым с командой `игра`, игра
начнёт новый пример. В терминале Windows с кириллицей в `--data` символы могут отправиться не
в UTF-8 — тогда сохраните JSON в файл в UTF-8 и передайте его через `--data-binary @файл`.

Сервер вернёт JSON Алисы с примером «сколько будет …». Если нужен общий для всех запросов
`FileAdapter` без `state` платформы, поставьте `isLocalStorage: false` в `config/skillGameConfig.ts`.
Команды: **`игра`**, **`повтор`**, **`пока`**.

## Ключевые места

- `GameController.action(intentName)` — логика в контроллере, а не в командах;
- `skillGameParam.ts` — интенты `game`/`replay`/`by`; `game` запускает новый пример;
- `userData` хранит `example`, `result`, `isGame`; данные мержатся, а не переприсваиваются;
- `bot.start('localhost', 3000)` — вебхук-сервер; `index.ts` не содержит готового блока `bot.test()`.

Чтобы поиграть с ботом в консоли без сервера, замените в `index.ts` `new Bot()` на `new BotTest()` из `umbot/test`, а `bot.start(...)` — на `bot.test({ isShowResult: true, isShowStorage: true, isShowTime: true })`.
