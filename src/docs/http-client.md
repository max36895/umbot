# Кастомизация HTTP-слоя

Вы можете заменить встроенный `fetch` на любой совместимый HTTP-клиент через
`AppContext.httpClient`. Это позволяет добавлять retry-логику, тайм-ауты, tracing, моки в тестах и т.д.

Клиент возвращает стандартный `Response`, включая `headers: Headers`. В тестах используйте
`new Response(body, { status, headers })`: неполный объект с `ok`/`json` не реализует этот контракт.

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

- Повторяются только 429 и сетевые ошибки `fetch` **до установления соединения**: `TypeError`
  с причиной `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`,
  `UND_ERR_CONNECT_TIMEOUT`. Такой запрос не мог дойти до платформы, повтор безопасен и для
  неидемпотентного POST. `TypeError` после отправки (обрыв сокета, `UND_ERR_SOCKET`,
  `ECONNRESET`) и `TypeError` без причины не повторяются — платформа могла уже обработать
  отправку, повтор стал бы дублем сообщения. Остальные статусы не повторяются:
  4xx — запрос неверен и при повторе отклонится снова; 5xx — сознательно, платформа могла
  уже обработать отправку.
- Пауза берётся из `Retry-After` (заголовок, секунды или HTTP-дата) либо из тела ответа
  (`parameters.retry_after` у Telegram). Если платформа просит ждать дольше `maxDelayMs`,
  повтор не делается: раньше её просьбы повторять нельзя.
- Без `Retry-After` — экспоненциальный backoff от `baseDelayMs` (по умолчанию 500 мс)
  с потолком `maxDelayMs` (по умолчанию 8000 мс).
- Пауза не выходит за бюджет вызова: сигнал `Request` (тайм-аут `maxTimeQuery` или
  остановка бота) прерывает ожидание, и вызывающий получает последний отказ платформы —
  429 с `retry_after` в теле, а не ошибку тайм-аута. Поэтому просьба платформы ждать
  дольше остатка бюджета завершается возвратом 429 без повтора.
- Отменённый запрос (тайм-аут `Request` или остановка бота через `signal`) не повторяется:
  время или разрешение на отправку истекли.

Ограничения и взаимодействие:

- Плагин оборачивает клиент, установленный на момент `bot.use(outboundRetry())` — заменяйте
  `httpClient` до подключения плагина.
- Повтор может удвоить доставку, если соединение оборвалось после того, как платформа
  обработала запрос. Плагин исключает этот случай по кодам сетевых ошибок (см. выше), но
  сторонний `fetch` без причины (`cause.code`) считается «доказательств нет» и не повторяется.
  Для чтения (getUpdates, запросы серверов загрузки) дубль безвреден.
- У `TelegramRequest` есть встроенный единичный повтор 429 с паузой до 5 с. Включённый
  плагин перекрывает его: первый повтор делает плагин; встроенный сработает только если
  после повторов плагина Telegram всё ещё отвечает 429 с `retry_after` ≤ 5 с (суммарно
  не больше `maxAttempts + 1` попыток на один вызов).
- Идущий повтор не задерживает `bot.close()` дольше паузы: сигнал остановки
  прерывает ожидание, и текущая отправка сразу получает отказ платформы.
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

Этот мок проверяет внешние вызовы бизнес-логики. Чтобы проверить **исходящий запрос платформы**
(`sendMessage` и т.п.), используйте `bot.simulate(..., { captureOutgoing: true })` — он сам
подменяет `httpClient`, не пускает запросы в сеть и возвращает перехваченные вызовы; пример —
в [Тестировании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#проверка-исходящих-запросов-captureoutgoing).

## Результат запроса при ошибке

`Request.send()` не бросает исключений: при ошибке возвращается `{ status: false, data: null, err }`. Если сервер
ответил, но не 2xx, в результате есть ещё `httpStatus`, `errorBody` (тело ответа, до 1000 символов) и `headers`
(имена в нижнем регистре). По ним можно отличить «повторить позже» (429) от ошибки запроса (400) и прочитать
паузу, которую платформа отдаёт только заголовком (`Retry-After` у Slack). При тайм-ауте и сетевой ошибке этих
полей нет. `Request` редактирует URL для логов: скрывает userinfo, секретные query-параметры
(`token`, `api_key`, `hash`, `rhash` и т.п.) и сегменты пути, похожие на ключи. Из заголовков ответа
исключаются `set-cookie`, `cookie`, `authorization` и `proxy-authorization` — они не нужны для повтора.
Для Telegram Bot API дополнительно скрывается токен из URL, если он встречается в тексте ошибки
клиента или в теле ответа с ошибкой.

```ts
const res = await request.send('https://api.example.com/method');
if (!res.status && res.httpStatus === 429) {
    // res.errorBody — причина отказа, res.headers['retry-after'] — пауза (если есть)
    const error = platformErrorFromRequest(res, { platform: 'slack', action: 'chat.postMessage' });
    console.log(error.retryAfterMs); // из заголовка или retry_after в теле
}
```

`TelegramRequest` пользуется этим сам: на 429 с `retry_after` до 5 секунд запрос повторяется один раз с тем же
телом. Более долгую паузу (например, лимит 20 сообщений в минуту в группах) ждать внутри ответа на вебхук нельзя —
такое сообщение не отправляется, причина пишется в лог. Автоматические повторы 429 и сетевых сбоев для всех
платформ сразу включаются плагином [`outboundRetry`](#готовый-плагин-outboundretry).

## Редиректы: opt-in с allowlist

По умолчанию `Request` не выполняет редиректы (`redirect: 'manual'`): клиенты фреймворка ходят на фиксированные
endpoint'ы платформ, а `Authorization`, `X-Viber-Auth-Token` и токен Telegram в URL не должны уехать на сторонний
хост при компрометации DNS/CDN или редиректе со стороны API.

Для capability-URL (например, загрузка файла по адресу, который вернул API платформы) переход можно разрешить
явно — только на доверенные хосты и на один вызов:

```ts
const request = new Request(ctx);
request.url = capabilityUrl; // capability-URL несёт собственный токен, если он нужен
request.redirect = 'follow';
request.allowRedirectHosts = ['files.slack.com']; // hostname; при нестандартном порте — 'host:port'
const res = await request.send();
```

Правила `follow`:

- без непустого `allowRedirectHosts` запрос отклоняется до сети;
- при смене origin (хост, порт или схема) заголовки `Authorization`, `Cookie` и `Proxy-Authorization`
  снимаются: они выданы исходному серверу. Остальные заголовки сохраняются, поэтому не передавайте
  в них долгоживущие секреты;
- запись без порта (`files.slack.com`) разрешает только порт протокола по умолчанию,
  с портом (`files.example.com:8443`) — ровно этот порт: редирект на другой порт того же
  хоста увёл бы запрос к другому сервису; регистр не важен, логин/пароль в `Location` запрещены;
- понижение `https → http` запрещено; разрешён `http → https`;
- не больше 3 переходов; общий таймаут `maxTimeQuery`/`signal` не продлевается;
- 303 (кроме HEAD) и 301/302 с POST становятся GET без тела, `Content-Type` и `Content-Length`;
  307/308 сохраняют метод и тело;
- `redirect` и `allowRedirectHosts` сбрасываются после `send()`, как остальные настройки вызова.

`Request` не создаёт потоковых тел (строка или `FormData`), поэтому повтор тела на 307/308 безопасен. Если
платформа может ответить 301/302 на загрузку, используйте 307-совместимый endpoint: тело при таком редиректе
по правилам HTTP отбрасывается.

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

## Диагностика отказов

При явно включённой диагностике отказ `Request.send` сообщает `api.error`,
сохраняя результат `status:false`. В исходящей операции ошибку представляет
`outbound.failed`, чтобы не дублировать одно событие. Категории HTTP переиспользуют
`platformErrorFromRequest`; семантические ошибки при HTTP 200 распознаёт
платформенный клиент. Подробности — [Диагностика](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics).

## Редиректы при загрузке вложений

Встроенный транспорт `downloadAttachmentFile` проверяет адрес, полученный при
установлении соединения. Проверяются все IPv4- и IPv6-адреса из ответа DNS.
Если среди них есть приватный или зарезервированный адрес, загрузка отклоняется.
Проверка действует и для разрешённых редиректов.

Эта политика применяется и к исходящему документу, когда файл по URL загружает бот.
Встроенный транспорт устанавливает прямые HTTP(S)-соединения средствами Node.js
и проверяет сертификат при HTTPS.
Для ответов со сжатием `gzip`, `deflate` или `br` лимит `maxBytes` применяется к
распакованным данным.
Для собственного прокси или тестового транспорта задайте
`AppContext.attachmentHttpClient` с той же сигнатурой, что у `httpClient`.
Этот транспорт отвечает за проверку конечного адреса, соблюдение `signal` и режим
`redirect: 'manual'`. Обычный `httpClient` применяется к API платформ. Для явно
доверенной загрузки с `allowPrivateHosts: true` он также служит транспортом вложений,
если `attachmentHttpClient` не задан.

`downloadAttachmentFile` из `umbot/plugins` использует ту же проверку адресов,
что `Request`: только HTTP(S), без понижения HTTPS до HTTP, без userinfo,
с точным сопоставлением host и порта. В цепочке не больше трёх переходов;
один `timeoutMs` охватывает все запросы и чтение файла. Промежуточные тела закрываются.

По умолчанию загрузчик разрешает переходы только на исходный хост и порт.
Для другого доверенного CDN укажите `IAttachmentDownloadOptions.allowRedirectHosts`
(список допустимых целей, без wildcard):

```ts
const data = await attachment.download({
    maxBytes: 10 * 1024 * 1024,
    timeoutMs: 30_000,
    allowRedirectHosts: ['cdn.example', 'files.example:8443'],
});
```

Каждый переход выполняется вручную после проверки `Location`. При смене origin
снимаются `Authorization`, `Cookie`, `Proxy-Authorization` и `Referer`.
Для публичного helper параметр `requestInit.redirect:'follow'` не обходит проверку;
`manual` и `error` полностью запрещают переходы. Это отличается от настроек
`Request`, где follow всегда требует явного allowlist.

Telegram-файлы и URL исходящих документов вообще не следуют редиректам:
у Telegram токен находится в пути URL; пользовательский allowlist этого не меняет.
Отказ политики возвращает `null` и предупреждение без исходного URL и секретов.
Allowlist ограничивает цели переходов, а не доверие к самому начальному URL.
