import { BotTest, IBotTestParams } from 'umbot/test';
import type { IMessageRef } from 'umbot';
import { FileAdapter } from 'umbot/plugins';
import skillStorageConfig from '../../config/skillStorageConfig';
import { DemoAdapter } from './DemoPlatform/DemoAdapter';

const bot = new BotTest();
bot.use(new DemoAdapter());
// FileAdapter хранит userData между запросами и перезапусками — ссылка
// на сообщение (IMessageRef) переживает рестарт процесса.
bot.use(new FileAdapter());
bot.setAppConfig(skillStorageConfig());

/**
 * Адресация сообщений umbot 3.2: полный адрес (чат/тред), ссылка на доставленное
 * сообщение (IMessageRef) и операции над ним. Контроллер текущего запроса —
 * готовый адрес: бот сам адресует чат диалога.
 */
bot.addCommand('напомни', ['напомни'], async (_, ctx) => {
    // Отправка в чат текущего диалога: контроллер как адрес.
    const ref = await bot.sendTo(ctx, { text: 'Через час встреча', buttons: ['Перенести'] });
    if (ref) {
        // Ref — плоский сериализуемый объект: сохраняем и используем позже,
        // даже после перезапуска процесса.
        ctx.userData.reminderRef = ref;
        ctx.text = `Напоминание доставлено, ссылка сохранена (#${String(ref.messageId)}).`;
    } else {
        ctx.text = 'Не удалось доставить — причина в логе.';
    }
});

bot.addCommand('обнови', ['обнови'], async (_, ctx) => {
    const saved = ctx.userData.reminderRef as IMessageRef | undefined;
    if (!saved) {
        ctx.text = 'Сначала создайте напоминание: "напомни".';
        return;
    }
    // Правка по сохранённой ссылке — работает из любого запроса.
    await bot.editMessage(saved, { text: 'Через час встреча (перенесена)', buttons: ['Отменить'] });
    ctx.text = 'Напоминание обновлено.';
});

bot.addCommand('ответь', ['ответь'], async (_, ctx) => {
    const saved = ctx.userData.reminderRef as IMessageRef | undefined;
    if (!saved) {
        ctx.text = 'Сначала создайте напоминание: "напомни".';
        return;
    }
    // replyTo — отправка с цитированием исходного сообщения. Telegram
    // покажет цитату, демо-платформа печатает, на что отвечает.
    const ref = await bot.replyTo(saved, 'Уточнение: встреча в переговорной «Восток».');
    ctx.text = ref
        ? 'Уточнение отправлено ответом на напоминание.'
        : 'Платформа не смогла ответить.';
});

bot.addCommand('удали', ['удали'], async (_, ctx) => {
    const saved = ctx.userData.reminderRef as IMessageRef | undefined;
    if (!saved) {
        ctx.text = 'Сначала создайте напоминание: "напомни".';
        return;
    }
    const ok = await bot.deleteMessage(saved);
    ctx.text = ok ? 'Напоминание удалено.' : 'Платформа не смогла удалить.';
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text =
        'Команды: "напомни" (sendTo + ref), "обнови" (editMessage), ' +
        '"ответь" (replyTo), "удали" (deleteMessage).';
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
    isShowStorage: true,
    isShowTime: true,
};
bot.test(params).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
