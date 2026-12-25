import { BotTest, IBotTestParams } from 'umbot/test';
import skillDefaultConfig from '../../config/skillDefaultConfig';
import { DemoAdapter } from './DemoPlatform/DemoAdapter';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const bot = new BotTest();
bot.use(new DemoAdapter());
// autoTyping: «печатает» ядро показывает само при приёме каждого запроса.
// Без опции то же самое делает разработчик вызовом bot.typing(ctx).
bot.setAppConfig({ ...skillDefaultConfig(), autoTyping: true });

/** Подключаем обработку команд. */
bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text = 'Привет! Команды: "спроси" — поток ответа, "долго" — долгая подготовка.';
});

// Потоковый ответ: один пост + правки вместо сотни отдельных сообщений.
// Реальный источник кусочков — AsyncIterable LLM; здесь он имитируется.
bot.addCommand('спроси', ['спроси'], async (_, ctx) => {
    const stream = bot.streaming(ctx); // адрес текущего диалога из контроллера
    const parts = ['Ре', 'ально ', 'длинный ', 'ответ ', 'по ', 'частям.'];
    for (const part of parts) {
        await delay(400); // имитация генерации следующего кусочка
        stream.append(part); // синхронно, правки платформа видит не чаще 2 с
    }
    await stream.finish(); // финальный текст уходит всегда
});

// Долгая подготовка: ядро само показало «печатает» (autoTyping), действие
// живёт ~5 секунд — для более долгих ожиданий показывайте его сами.
bot.addCommand('долго', ['долго'], async (_, ctx) => {
    await bot.typing(ctx); // разовый индикатор по адресу текущего диалога
    await delay(3000); // имитация медленного сервиса
    ctx.text = 'Готово: подготовка заняла 3 секунды.';
});

// Добавляем команду для выхода
bot.addCommand('exit', [/^пока$/], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Пока, пока!';
});

// bot.run();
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
