# LLM-коннектор

`createLlmConnector` из `umbot/extPlugins` — готовый агентский слой поверх любого LLM: контекст из истории, вызовы
инструментов, бюджет времени и итераций, отмена, повторы и понятные ошибки. Пакет не зависит от AI SDK: провайдер —
тонкий адаптер к OpenAI, Anthropic, YandexGPT или локальной модели.

## Быстрый старт

```ts
import { createLlmConnector, createMessageHistory } from 'umbot/extPlugins';

const history = createMessageHistory({ maxMessages: 50 });
bot.use(history.plugin);

const llm = createLlmConnector({
    provider: myProvider,
    history,
    system: 'Ты — ассистент поддержки. Отвечай кратко.',
    tools: [weatherTool],
});
bot.use(llm.plugin);

bot.addCommand('ask', ['спроси'], async (_, ctx) => {
    ctx.text = await llm.reply(ctx);
});
```

`reply(ctx)` собирает контекст: `system`, последние сообщения `history.latest` и текущий ввод (если его ещё нет в
истории — без дубля), затем вызывает провайдера и выполняет tool-цикл. После ответа `ctx.text` записывается в
историю обычным плагином истории. Текущий ввод обязателен: пустой (медиа без подписи, событие без текста) даёт
`LlmError(kind: 'input')` даже при непустой истории — модель не должна отвечать на старый контекст. Признак
«история уже записала текущее сообщение» даёт `history.hasCurrentIncoming(ctx)`; без него (свой store-контракт)
коннектор сравнивает текст с последним сообщением истории. Явный `input`, отличный от текста запроса, добавляется
в контекст отдельным сообщением.

## Провайдер

```ts
import { BotPlatformError } from 'umbot';
import type { ILlmProvider } from 'umbot/extPlugins';

const myProvider: ILlmProvider = {
    async complete(request) {
        const res = await fetch(process.env.LLM_URL!, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${process.env.LLM_KEY}`,
            },
            signal: request.signal, // дедлайн и отмена коннектора
            body: JSON.stringify({
                messages: request.messages,
                tools: request.tools,
                max_tokens: request.maxOutputTokens,
            }),
        });
        if (!res.ok) {
            // BotPlatformError сохраняет kind/retryAfter для повторов
            throw new BotPlatformError('LLM HTTP error', { kind: 'server' });
        }
        const data = (await res.json()) as { text?: string };
        return { text: data.text ?? '' };
    },
};
```

Провайдер обязан передать `request.signal` в HTTP-клиент: по нему коннектор отменяет запрос при общем дедлайне
`timeoutMs` и внешней отмене. Без этого повисший запрос нельзя остановить — коннектор вернёт ошибку, но соединение
останется.

## Инструменты

```ts
import type { ILlmTool } from 'umbot/extPlugins';

const weatherTool: ILlmTool = {
    name: 'weather',
    description: 'Текущая погода в городе',
    parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
    },
    async execute(args, ctx, { signal }) {
        const city = (args as { city?: string }).city ?? '';
        return { city, temp: await fetchWeather(city, { signal }) };
    },
};
```

- Модель возвращает `toolCalls`; коннектор выполняет их по порядку и отправляет результаты обратно модели.
- Результат ограничен `maxToolResultChars` (по умолчанию 8000), чтобы не раздувать контекст. Лимит применяется
  при сериализации. После исчерпания лимита коннектор перестаёт читать значения полей и элементов,
  а глубина обхода ограничена 12 уровнями.
- Повторный тот же tool call с теми же аргументами в одном reply выполняется **один раз** (memo): повторный
  результат берётся из кэша. Это защита от дублей внутри хода, а не замена бизнес-идемпотентности между ходами —
  инструменты с побочными эффектами должны иметь свой ключ идемпотентности.
- Ошибка инструмента по умолчанию возвращается модели как `{"error": "..."}` — она может исправиться или
  ответить текстом. `toolError: 'throw'` прерывает reply `LlmError(kind: 'tool')`.
- Всего tool-вызовов за reply ограничено `maxToolCalls` (по умолчанию 8), итераций «модель → tools → модель» —
  `maxIterations` (по умолчанию 4). Превышение — `LlmError(kind: 'budget')`.

## Бюджеты и отмена

| Опция                | По умолчанию | Что делает                                                      |
| -------------------- | ------------ | --------------------------------------------------------------- |
| `timeoutMs`          | 30000        | Общий дедлайн reply; `0` — без дедлайна                         |
| `maxIterations`      | 4            | Итерации tool-цикла                                             |
| `maxToolCalls`       | 8            | Tool-вызовы за reply                                            |
| `historyLimit`       | 20           | Сколько сообщений истории брать                                 |
| `maxHistoryChars`    | 12000        | Предел символов контекста (system и последний ввод сохраняются) |
| `maxOutputTokens`    | —            | Передаётся провайдеру                                           |
| `maxToolResultChars` | 8000         | Ограничение результата инструмента                              |

`reply(ctx, input?, { signal })` принимает внешний `AbortSignal`. Отмена по дедлайну — `LlmError(kind: 'timeout')`,
внешняя — `LlmError(kind: 'aborted')`. Дедлайн покрывает не только провайдера и инструменты, но и обращения к
истории: чтение `history.latest` и запись tool-сообщений (`recordToolMessages`) не держат reply дольше
`timeoutMs`, даже если store отвечает медленно.

## Повторы

`retry: { attempts, baseDelayMs, maxDelayMs }` повторяет только временные ошибки: `BotPlatformError` или
`LlmError` с `retryable: true` (rate limit, сеть, 5xx), а также любую ошибку с `retryable: true`/
`retryAfterMs`. Пауза уважает `retryAfterMs` и не выходит за `maxDelayMs` и общий дедлайн. Остальные
ошибки, включая `LlmError` с `retryable: false`, не повторяются.
Дефолты: `attempts: 2` (всего попыток, включая первую — то есть один повтор), `baseDelayMs: 500`,
`maxDelayMs: 8000`.

## Ошибки

`LlmError` содержит `kind`:

- `input` — нет ввода пользователя;
- `timeout` / `aborted` — дедлайн или внешняя отмена;
- `rate_limit` — провайдер ограничил частоту (после исчерпания повторов);
- `provider` — ошибка провайдера; нативная причина в `cause`;
- `invalid_response` — ответ без текста, некорректные `toolCalls`, пустой финальный ответ;
- `budget` — превышены итерации/tool-вызовы;
- `tool` — инструмент упал при `toolError: 'throw'`.

Текст ошибки не содержит промпт или ответ модели. Для диагностики используйте `cause`.

`reply` бросает `LlmError` наружу — обработайте его в команде, иначе при первом таймауте бот не ответит:

```ts
import { LlmError } from 'umbot/extPlugins';

bot.addCommand('ask', ['спроси'], async (_, ctx) => {
    try {
        ctx.text = await llm.reply(ctx);
    } catch (error) {
        if (
            error instanceof LlmError &&
            (error.kind === 'timeout' || error.kind === 'rate_limit')
        ) {
            ctx.text = 'Сервис перегружен, попробуйте позже.';
        } else if (error instanceof LlmError && error.kind === 'budget') {
            ctx.text = 'Запрос слишком сложный — переформулируйте.';
        } else {
            throw error;
        }
    }
});
```

## «Печатает» и история

- При `typing: true` (по умолчанию) коннектор показывает «печатает» через `bot.typing(ctx)` и обновляет его раз в
  `typingIntervalMs` (4000 мс). Платформа без capability просто вернёт `false` — индикатор выключится.
- `recordToolMessages: true` записывает tool-результаты в историю для аудита. В контекст следующего turn'а
  tool-сообщения не подмешиваются: без assistant `tool_calls` строгие провайдеры их отвергают.
- Streaming в v1 не входит: для длинных ответов используйте `bot.streaming` и передавайте внешний `signal`.

## Retrieval и границы

RAG/vector store не реализуются: retrieval — внешний. Подмешайте найденные документы в `system` или сообщения
контекста; коннектор отвечает за вызов модели, инструменты и бюджеты.

Не покрыто сознательно: подсчёт стоимости токенов (зависит от провайдера), автоматические повторы неидемпотентных
tool-эффектов, streaming. Тесты — `tests/extPlugins/llm.test.ts` (mock provider, без сети).
