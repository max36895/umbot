// fallback.js
// Запуск: node --expose-gc fb.js
// Бенчмарк для проверки скорости обработки fallback команд.
// Реплики готовятся до замера: в RPS только обработка, без генерации и сериализации запроса.

const { Bot } = require('../dist/index');
const { fullPlatforms, T_ALISA } = require('../dist/plugins');

const crypto = require('node:crypto');

const COMMAND_COUNT = 1000;

// Размер пула реплик: дальше он ходит по кругу.
const REQUESTS = 10000;

const PHRASES = [
    'привет',
    'пока',
    'справка',
    'отмена',
    'помощь',
    'старт',
    'найти',
    'сохранить',
    'показать',
    'удалить',
    'запустить игру',
    'остановить',
    'настройки',
    'обновить',
];

function setupCommands(bot, count) {
    bot.clearCommands();
    for (let i = 0; i < count; i++) {
        const phrase = `${PHRASES[i % PHRASES.length]}_${Math.floor(i / PHRASES.length)}`;
        bot.addCommand(`cmd_${i}`, [phrase], (cmd, ctrl) => {
            ctrl.text = 'handled cmd';
        });
    }
}

function mockRequest(text, n) {
    return JSON.stringify({
        meta: {
            locale: 'ru-Ru',
            timezone: 'UTC',
            client_id: 'local',
            interfaces: { screen: true },
        },
        session: {
            message_id: 1,
            session_id: `s_${n}`,
            skill_id: 'stress',
            user_id: `u_${n}`,
            new: n % 10 === 0,
        },
        request: { command: text, original_utterance: text, type: 'SimpleUtterance', nlu: {} },
        state: { session: {} },
        version: '1.0',
    });
}

const bot = new Bot(T_ALISA);
bot.setAppConfig({
    isLocalStorage: true,
});
// Заглушка логгера: без неё logWarn/logError пишут файлы в дефолтные
// json/ и logs/ в корне репозитория.
bot.setLogger({
    error: () => {},
    warn: () => {},
    log: () => {},
});
bot.use(fullPlatforms);
setupCommands(bot, COMMAND_COUNT);
bot.addCommand('start', ['/start'], (_, bt) => {
    bt.text = 'start';
});
bot.addCommand('help', ['/help'], (_, bt) => {
    bt.text = 'help';
});
bot.addCommand('*', ['*'], (_, bt) => {
    bt.text = 'hello my friend';
});

// Тест с fallback (*) командой
async function fallbackTest() {
    console.log(
        '🧪 Тест с fallback командами (неизвестные запросы)\n' +
            'Проверяет сценарий, когда все запросы пользователя не удалось найти среди команд',
    );

    const results = [];
    const iterations = 50000;
    const requests = Array.from({ length: REQUESTS }, (_, n) =>
        mockRequest(crypto.randomBytes(20).toString('hex'), n),
    );
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
        const startReq = performance.now();
        const result = await bot.run('alisa', requests[i % requests.length]);
        if (result?.response?.text !== 'hello my friend') throw new Error('Не сработал fallback');
        results.push(performance.now() - startReq);
    }

    const totalTime = performance.now() - start;
    const avg = results.reduce((a, b) => a + b, 0) / results.length;
    const rps = (iterations / totalTime) * 1000;

    console.log(`   Fallback запросов: ${iterations}`);
    console.log(`   Общее время: ${totalTime.toFixed(2)} мс`);
    console.log(`   Среднее время: ${avg.toFixed(6)} мс`);
    console.log(`   RPS: ${rps.toFixed(0)}`);

    return rps;
}

fallbackTest()
    .finally(() => bot.close())
    .catch((err) => {
        console.error('Ошибка теста', err);
        process.exitCode = 1;
    });
