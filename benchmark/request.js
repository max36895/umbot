// Ручная отправка альбома Telegram. Требуются TELEGRAM_TOKEN, TELEGRAM_CHAT_ID и путь к фото.
const { resolve } = require('node:path');
const { AppContext } = require('../dist');
const { TelegramRequest } = require('../dist/plugins');

async function start() {
    const { TELEGRAM_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
    if (!token || !chat || !process.argv[2]) {
        console.error('Укажите TELEGRAM_TOKEN, TELEGRAM_CHAT_ID и путь к фото аргументом скрипта.');
        process.exitCode = 1;
        return;
    }
    const context = new AppContext();
    context.setAppConfig({ tokens: { telegram: { token } } });
    const api = new TelegramRequest(context);
    const media = 'attach://' + resolve(process.argv[2]);
    const result = await api.sendMediaGroup(chat, [
        { type: 'photo', media },
        { type: 'photo', media },
        { type: 'photo', media },
    ]);
    if (!result?.ok) throw new Error('Telegram отклонил отправку');
    console.log('Альбом отправлен.');
}
start().catch(() => {
    console.error('Не удалось отправить альбом. Проверьте файл, токен и чат.');
    process.exitCode = 1;
});
