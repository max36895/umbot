import { BotTest, IBotTestParams } from 'umbot/test';
import skillStorageConfig from '../../config/skillStorageConfig';
import { DemoAdapter } from './DemoPlatform/DemoAdapter';

const bot = new BotTest();
bot.use(new DemoAdapter());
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
    const saved = ctx.userData.reminderRef as { platform: string; messageId: number } | undefined;
    if (!saved) {
        ctx.text = 'Сначала создайте напоминание: "напомни".';
        return;
    }
    // Правка по сохранённой ссылке — работает из любого запроса.
    await bot.editMessage(
        { ...saved, messageId: saved.messageId },
        { text: 'Через час встреча (перенесена)', buttons: ['Отменить'] },
    );
    ctx.text = 'Напоминание обновлено.';
});

bot.addCommand('удали', ['удали'], async (_, ctx) => {
    const saved = ctx.userData.reminderRef as { platform: string; messageId: number } | undefined;
    if (!saved) {
        ctx.text = 'Сначала создайте напоминание: "напомни".';
        return;
    }
    const ok = await bot.deleteMessage({ ...saved, messageId: saved.messageId });
    ctx.text = ok ? 'Напоминание удалено.' : 'Платформа не смогла удалить.';
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text =
        'Команды: "напомни" (sendTo + ref), "обнови" (editMessage), "удали" (deleteMessage).';
});

// Добавляем команду для выхода
bot.addCommand('exit', ['пока'], (_, bController) => {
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
bot.test(params);
