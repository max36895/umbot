# Кастомизация HTTP-слоя

Вы можете заменить встроенный `fetch` на любой совместимый HTTP-клиент через
`AppContext.httpClient`. Это позволяет добавлять retry-логику, тайм-ауты, tracing, моки в тестах и т.д.

## Зачем это нужно?

- **Тайм-ауты** — ограничение времени запросов
- **Retry-логика** — повторные попытки при ошибках
- **Tracing** — трассировка запросов
- **Моки** — подмена в тестах

## Пример: тайм-аут

```ts
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot();
bot.use(fullPlatforms);
const ctx = bot.getAppContext();

ctx.httpClient = async (input, init) => {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), 5000);
    try {
        const res = await fetch(input, { ...init, signal: controller.signal });
        clearTimeout(id);
        return res;
    } catch (e) {
        clearTimeout(id);
        throw e;
    }
};

bot.start('localhost', 3000);
```

## Пример: retry-логика

Для повторов 429/сетевых сбоев обычно достаточно готового плагина
[`outboundRetry`](#готовый-плагин-outboundretry) — пример ниже показывает, как устроена
такая логика изнутри, если вам нужен собственный вариант с другими правилами.

```ts
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot();
bot.use(fullPlatforms);
const ctx = bot.getAppContext();

ctx.httpClient = async (input, init) => {
    const maxRetries = 3;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetch(input, init);
            if (res.ok) return res;
            lastError = new Error(`HTTP ${res.status}`);
        } catch (e) {
            lastError = e as Error;
        }
        // Экспоненциальная задержка перед повтором
        if (attempt < maxRetries) {
            await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
        }
    }
    throw lastError;
};

bot.start('localhost', 3000);
```

## Готовый плагин: `outboundRetry`

Писать retry-логику вручную не обязательно: плагин `outboundRetry` из `umbot/plugins` оборачивает
`httpClient` и повторяет отказы 429 (flood control) и сетевые сбои, ожидая паузу, которую назвала
платформа (`Retry-After` в заголовке или `retry_after` в теле ответа Telegram). Плагин опциональный
и выключен по умолчанию: без него отказ 429/сети завершает отправку как неуспех, как раньше.

```ts
import { Bot } from 'umbot';
import { fullPlatforms, outboundRetry } from 'umbot/plugins';

const bot = new Bot().use(fullPlatforms).use(outboundRetry({ maxAttempts: 4, maxDelayMs: 10_000 }));

bot.start('localhost', 3000);
```

Правила повтора:

- Повторяются только 429 и сетевые ошибки `fetch` (`TypeError`): при 429 запрос платформой
  не принят, при сетевом сбое соединение не установлено. Остальные статусы не повторяются:
  4xx — запрос неверен и при повторе отклонится снова; 5xx — сознательно, платформа могла
  уже обработать отправку, и повтор стал бы дублем.
- Пауза берётся из `Retry-After` (заголовок, секунды или HTTP-дата) либо из тела ответа
  (`parameters.retry_after` у Telegram). Если платформа просит ждать дольше `maxDelayMs`,
  повтор не делается: раньше её просьбы повторять нельзя.
- Без `Retry-After` — экспоненциальный backoff от `baseDelayMs` (по умолчанию 500 мс)
  с потолком `maxDelayMs` (по умолчанию 8000 мс).
- Отменённый запрос (тайм-аут `Request` или остановка бота через `signal`) не повторяется:
  время или разрешение на отправку истекли.

Ограничения и взаимодействие:

- Плагин оборачивает клиент, установленный на момент `bot.use(outboundRetry())` — заменяйте
  `httpClient` до подключения плагина.
- Повтор может удвоить доставку, если соединение оборвалось после того, как платформа
  обработала запрос. Для отправок это риск дубля сообщения, для чтения (getUpdates,
  запросы серверов загрузки) — безвредно.
- У `TelegramRequest` есть встроенный единичный повтор 429 с паузой до 5 с. Включённый
  плагин перекрывает его: первый повтор делает плагин; встроенный сработает только если
  после повторов плагина Telegram всё ещё отвечает 429 с `retry_after` ≤ 5 с (суммарно
  не больше `maxAttempts + 1` попыток на один вызов).
- Идущий повтор дожидается своей паузы при `bot.close()` — до `maxDelayMs` на попытку.
  Держите `maxDelayMs` умеренным, если ответы вебхука не должны задерживаться надолго.

## Пример: tracing (логирование запросов)

```ts
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot();
bot.use(fullPlatforms);
const ctx = bot.getAppContext();

ctx.httpClient = async (input, init) => {
    const start = performance.now();
    // input может быть string | URL | Request — сужаем тип
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    console.log(`[HTTP] → ${init?.method ?? 'GET'} ${url}`);

    try {
        const res = await fetch(input, init);
        const ms = (performance.now() - start).toFixed(1);
        console.log(`[HTTP] ← ${res.status} ${url} (${ms}ms)`);
        return res;
    } catch (e) {
        const ms = (performance.now() - start).toFixed(1);
        console.log(`[HTTP] ✗ ${url} ERROR (${ms}ms): ${e}`);
        throw e;
    }
};

bot.start('localhost', 3000);
```

## Пример: мок в тестах

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';

const bot = new BotTest();
bot.use(fullPlatforms);
const ctx = bot.getAppContext();

// Подменяем fetch на мок
ctx.httpClient = async (input, init) => {
    // input может быть string | URL | Request — сужаем тип
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    if (url.includes('api.weather.com')) {
        return new Response(JSON.stringify({ temp: 25 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    }

    return new Response('Not Found', { status: 404 });
};

// Запускаем через simulate() — в отличие от интерактивного bot.test()
// он не блокируется в ожидании ввода из консоли (реальных запросов к API
// платформ нет и там, и там — оба выставляют skipAutoReply)
await bot.simulate('какая сегодня погода?');
```

## Результат запроса при ошибке

`Request.send()` не бросает исключений: при ошибке возвращается `{ status: false, data: null, err }`. Если сервер
ответил, но не 2xx, в результате есть ещё `httpStatus` и `errorBody` (тело ответа, до 1000 символов). По ним можно
отличить «повторить позже» (429) от ошибки запроса (400). При тайм-ауте и сетевой ошибке этих полей нет.
Для Telegram Bot API `Request` скрывает токен из URL, если он встречается в тексте
ошибки клиента или в теле ответа с ошибкой.

```ts
const res = await request.send('https://api.example.com/method');
if (!res.status && res.httpStatus === 429) {
    // res.errorBody — причина отказа и параметры повтора от API
}
```

`TelegramRequest` пользуется этим сам: на 429 с `retry_after` до 5 секунд запрос повторяется один раз с тем же
телом. Более долгую паузу (например, лимит 20 сообщений в минуту в группах) ждать внутри ответа на вебхук нельзя —
такое сообщение не отправляется, причина пишется в лог. Автоматические повторы 429 и сетевых сбоев для всех
платформ сразу включаются плагином [`outboundRetry`](#готовый-плагин-outboundretry).

## Отмена запроса (`Request.signal`)

У `Request` кроме таймаута `maxTimeQuery` есть поле `signal` — внешний сигнал отмены. Оба действуют вместе:
запрос обрывается, что бы ни сработало раньше. Как и тело запроса, `signal` относится к одному вызову и
сбрасывается после `send()`, а подписка запроса на внешний сигнал снимается после его завершения — долгоживущий
сигнал (сеанс long polling) не копит подписки. Так встроенные адаптеры обрывают долгий запрос long polling при
`bot.stopPolling()`.

```ts
import { Bot, Request } from 'umbot';

const appContext = new Bot().getAppContext();
const controller = new AbortController();
const request = new Request(appContext);
request.maxTimeQuery = 35_000;
request.signal = controller.signal;
const pending = request.send('https://api.example.com/updates');
controller.abort(); // send() вернёт { status: false, err } без ожидания таймаута
```

## Какой тип использовать?

`httpClient` должен соответствовать сигнатуре:

```ts
type THttpClient = (url: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
```

Это совместимо с глобальным `fetch` в Node.js 20.19+, а также с библиотеками типа `node-fetch`, `undici`, `got` (через обёртку).
