import { BotTest, IBotTestParams } from 'umbot/test';
import skillDefaultConfig from '../../config/skillDefaultConfig';
import { DemoAdapter } from './DemoPlatform/DemoAdapter';

const bot = new BotTest();
bot.use(new DemoAdapter());
bot.setAppConfig(skillDefaultConfig());

const platform = 'demo_push';

bot.addCommand('welcome', ['привет'], (_, ctx) => {
    ctx.text = 'Команды: "рассылка" (broadcast), "личное" (send), "скрыто" (ephemeral).';
    ctx.buttons.addBtn('Рассылка');
});

/**
 * Рассылка одного сообщения многим: текст/кнопки под каждого получателя,
 * прогресс через onResult. Темп задаёт лимит адаптера (у демо его нет).
 */
bot.addCommand('broadcast', ['рассылка'], async (_, ctx) => {
    const recipients = ['user-1', 'user-2', 'user-3'];
    const { sent, failed } = await bot.broadcast(
        recipients,
        (userId) => ({
            text: `Привет, ${String(userId)}! Вышел новый выпуск.`,
            buttons: ['Открыть'],
        }),
        platform,
        {
            onResult: (userId, ok) => {
                console.log(`  [рассылка] ${String(userId)}: ${ok ? 'доставлено' : 'отказ'}`);
            },
        },
    );
    ctx.text = `Рассылка: доставлено ${sent.length} из ${recipients.length}. Неудач: ${failed.length}.`;
});

/**
 * Проактивное сообщение конкретному пользователю — без входящего запроса.
 * `bot.send()` адресует личный диалог; для чата/треда есть `bot.sendTo()`.
 */
bot.addCommand('send', ['личное'], async (_, ctx) => {
    const result = await bot.send('user-42', 'Проактивное сообщение в личный диалог.', platform);
    ctx.text = result === false ? 'Не доставлено: причина в логе.' : 'Сообщение отправлено.';
});

/**
 * Скрытое сообщение: видит только получатель. На платформе без capability
 * `sendEphemeral` метод бросает `BotUnsupportedError` — публичная отправка
 * сознательно не подменяет скрытую.
 */
bot.addCommand('ephemeral', ['скрыто'], async (_, ctx) => {
    try {
        const ok = await bot.ephemeral(ctx, 'Этот код видит только отправитель: 4242.');
        ctx.text = ok ? 'Скрытое сообщение отправлено.' : 'Платформа отказала.';
    } catch (error) {
        ctx.text = `Платформа не поддерживает скрытые сообщения: ${String(error)}`;
    }
});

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
