import { BaseBotController } from 'umbot';
import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import skillStorageConfig from '../../config/skillStorageConfig';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Контроллер нужен только для демонстрации ошибки в `action()`: такие
 * ошибки попадают в диагностику (`action.error`), а ошибка внутри callback
 * команды пока только логируется.
 */
class ErrorController extends BaseBotController {
    public action(intentName: string | null, isCommand: boolean, isStep: boolean): void {
        // Команды и шаги уже сформировали ответ — не перетираем его.
        if (isCommand || isStep) {
            return;
        }
        if (intentName === 'errorIntent') {
            throw new Error('Демо: сбой внутри action()');
        }
    }
}

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем все доступные платформы
bot.initBotController(ErrorController);
// Интент «ошибка» уходит в action() контроллера — оттуда исключение
// увидит диагностика. Команды ищутся раньше интентов и не затрагиваются.
bot.setPlatformParams({ intents: [{ name: 'errorIntent', slots: ['ошибка'] }] });
bot.setAppConfig({
    ...skillStorageConfig(),
    // Диагностика выключена по умолчанию: включаем явно и снижаем порог
    // «медленного» запроса, чтобы он сработал в демо быстро.
    diagnostics: { enabled: true, trace: false, slowRequestMs: 50 },
});

/**
 * Асинхронный NLU-провайдер. Результат ожидается до middleware и поиска
 * команд, поэтому `ctx.nlu` обогащён уже в обработчике. `signal` отменяется
 * по `nluTimeoutMs` — долгий внешний запрос не должен держать ответ.
 */
bot.getAppContext().plugins.nlu = async (text, platformNlu, _platform, _request, { signal }) => {
    await delay(25); // имитация внешнего NLU-сервиса
    if (signal.aborted) {
        return platformNlu;
    }
    return {
        ...platformNlu,
        thisUser: {
            username: 'demo_user',
            first_name: text.includes('гость') ? 'Гость' : 'Друг',
        },
    };
};

/**
 * Хуки вокруг turn: стадии, которые не видны в middleware после `next()`.
 * Порядок успешного запроса:
 * beforeTurn → NLU → middleware → handler → afterHandler → ответ → afterResponse
 * → сохранение → afterSave.
 */
bot.onTurn({
    beforeTurn: ({ platform, conversationKey }) => {
        console.log(`[hook] beforeTurn: ${platform}, разговор ${conversationKey ?? '—'}`);
    },
    afterHandler: ({ outcome, durationMs, error }) => {
        console.log(`[hook] afterHandler: ${outcome}, ${durationMs.toFixed(1)} мс`);
        if (error) {
            console.log(`[hook] ошибка handler'а: ${String(error)}`);
        }
    },
    afterResponse: ({ outcome }) => {
        console.log(`[hook] afterResponse: ${outcome}`);
    },
    afterSave: ({ outcome }) => {
        console.log(`[hook] afterSave: ${outcome} — состояние сохранено`);
    },
});

// Подписки диагностики: события запроса, ошибки и медленные ответы.
bot.onDiagnostic((event) => {
    console.log(`[diagnostic] ${event.name} (${event.level})`);
});
bot.onError((report) => {
    console.log(`[diagnostic] ошибка ${report.errorKind}: ${report.safeError.message}`);
});
bot.onSlowRequest((report) => {
    console.log(
        `[diagnostic] медленный запрос: ${report.totalMs.toFixed(1)} мс ` +
            `(порог ${report.thresholdMs} мс)`,
    );
});

bot.addCommand('welcome', ['привет'], (_, ctx) => {
    // Асинхронный NLU уже отработал: имя пользователя пришло из провайдера.
    const name = ctx.nlu.getUserName()?.first_name ?? 'гость';
    ctx.text = `Привет, ${name}! Команды: "гость", "медленно", "ошибка".`;
});

bot.addCommand('guest', ['гость'], (_, ctx) => {
    ctx.text = `NLU-провайдер определил: ${ctx.nlu.getUserName()?.first_name ?? 'имя не найдено'}.`;
});

bot.addCommand('slow', ['медленно'], async (_, ctx) => {
    await delay(120); // выше порога slowRequestMs → сработает onSlowRequest
    ctx.text = 'Готово: обработка заняла 120 мс.';
});

// Ошибка action(): интент «ошибка» обрабатывает ErrorController выше.
// onError получит отчёт (action.error), а ответ пользователю не сломается.

// Добавляем команду для выхода
bot.addCommand('exit', [/^пока$/], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Пока, пока!';
});

/**
 * Отображаем ответ навыка в консоли.
 */
const params: IBotTestParams = {
    isShowResult: true,
    isShowStorage: false,
    isShowTime: true,
};
bot.test(params).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
