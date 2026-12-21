// stress-test.js
// Запуск: node --expose-gc stress-test.js
// Бенчмарк для теста стабильности. Показывает производительность фреймворка в различных сценариях.
// Запросы готовятся до замера: RPS — это обработка ядром, без генерации и сериализации
// запроса. Исключение — «реалистичный» тест: он эмулирует сервер и сериализует запрос и ответ.

const { Bot, BotController } = require('../dist/index');
const { fullPlatforms, FileAdapter, T_ALISA } = require('../dist/plugins');

const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { join } = require('node:path');
const { eventLoopUtilization } = require('node:perf_hooks').performance;

const COMMAND_COUNT = process.argv.includes('lite') ? 5 : 1000;

class StressController extends BotController {
    action(intentName) {
        if (intentName?.startsWith('cmd_')) {
            this.text = `OK: ${intentName}`;
        } else {
            this.text = 'fallback';
        }
    }
}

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

// Общая корректная проверка памяти: min(V8 heap-лимит, cgroup, RAM с учётом page cache).
// Старая версия на os.freemem() ложно отказывала в запуске на unix,
// где память занята page cache (ядро сбросит её при нехватке).
// Подробности — benchmark/availableMemory.js.
const { getAvailableMemoryMB } = require('./availableMemory');

function predictMemoryUsage(commandCount) {
    // Фактический замер (2026-08): ~466 Б на строковую команду.
    // Берём 1 КБ/команду с запасом + 55 МБ базового оверхеда фреймворка.
    return 55 + commandCount / 1024;
}

function setupCommands(bot, count) {
    bot.clearCommands();
    for (let i = 0; i < count; i++) {
        const phrase = `${PHRASES[i % PHRASES.length]}_${Math.floor(i / PHRASES.length)}`;
        bot.addCommand(`cmd_${i}`, [phrase], (cmd, ctrl) => {
            ctrl.text = 'handled cmd';
        });
    }
}

// Случайные «хвосты» реплик: за именем команды идёт произвольный текст.
const SUFFIXES = Array.from({ length: 256 }, () => crypto.randomBytes(20).toString('hex'));

// Запросы для стендов ядра готовятся до замера: генерация данных и сериализация
// не входят в RPS. Каждый запрос получает своего пользователя и сессию, чтобы
// параллельные запросы не выстраивались в очередь одного диалога.
let sequence = 0;

/**
 * Готовит запросы к Алисе с уникальными пользователями.
 * @param {'hit'|'fallback'} kind Найденная команда или промах
 * @param count Число запросов
 */
function makeRequests(kind, count) {
    return Array.from({ length: count }, () => {
        const n = sequence++;
        const suffix = SUFFIXES[n % SUFFIXES.length];
        const id = kind === 'hit' ? commandIds[n % commandIds.length] : null;
        const text =
            id === null
                ? suffix
                : `${PHRASES[id % PHRASES.length]}_${Math.floor(id / PHRASES.length)} ${suffix}`;
        return {
            id,
            body: JSON.stringify({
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
                request: {
                    command: text,
                    original_utterance: text,
                    type: 'SimpleUtterance',
                    nlu: {},
                },
                state: { session: {} },
                version: '1.0',
            }),
        };
    });
}

let errorsBot = [];
const bot = new Bot(T_ALISA);
const dbDir = process.argv.includes('--file-db')
    ? mkdtempSync(join(os.tmpdir(), 'umbot-stress-'))
    : null;
bot.setAppConfig(dbDir ? { isLocalStorage: false, json: dbDir } : { isLocalStorage: true });
bot.initBotController(StressController);
bot.setLogger({
    error: (msg) => {
        errorsBot.push(msg);
        console.error(msg);
    },
    warn: (msg) => {
        // чтобы не писался файл с предупреждениями
        errorsBot.push(msg);
        console.warn(msg);
    },
});
bot.use(fullPlatforms);
// Не будем подключать адаптер бд если храним данные внутри самой платформы
if (dbDir) {
    bot.use(new FileAdapter());
}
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

const commandIds = COMMAND_COUNT > 51 ? [0, 32, 51] : [0, 2, 3];
async function run({ id, body }) {
    const result = await bot.run(T_ALISA, body);
    if (id === null) {
        if (result?.response?.text !== 'fallback') throw new Error('Не сработал fallback');
    } else if (result?.response?.text !== 'OK: cmd_' + id) {
        throw new Error('Неверная команда для ' + id);
    }
    return result;
}

function getMemoryMB() {
    return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
}

function getMemoryRSSMB() {
    return Math.round(process.memoryUsage().rss / 1024 / 1024);
}

function validateResult(result) {
    return result?.response?.text;
}

// ───────────────────────────────────────
// 1. Тест нормальной нагрузки (основной)
// ───────────────────────────────────────
async function normalLoadTest(iterations = 200, concurrency = 2) {
    console.log(
        `\n🧪 Нормальная нагрузка: ${iterations} раундов × ${concurrency} параллельных вызовов\n`,
    );
    const eluBefore = eventLoopUtilization();

    const allLatencies = [];
    const errors = [];
    const memStart = getMemoryMB();
    const rssStart = getMemoryRSSMB();

    for (let round = 0; round < iterations; round++) {
        // Реплики раунда готовы до старта секундомера.
        const requests = makeRequests('hit', concurrency);
        const promises = [];
        for (let i = 0; i < concurrency; i++) {
            promises.push(
                (async () => {
                    const start = process.hrtime.bigint();
                    try {
                        const result = await run(requests[i]);
                        const latencyMs = Number(process.hrtime.bigint() - start) / 1e6;
                        if (!validateResult(result)) {
                            throw new Error(result);
                        }
                        allLatencies.push(latencyMs);
                        return { ok: true, latencyMs };
                    } catch (err) {
                        errors.push(err.message || err);
                        return { ok: false };
                    }
                })(),
            );
        }
        await Promise.all(promises);

        // Небольшая пауза между раундами (реалистичный интервал между сообщениями)
        if (round < iterations - 1) {
            // Диапазона от 50 до 100мс должно быть достаточно для проверки нагрузки
            await new Promise((r) => setTimeout(r, 50 + Math.random() * 50));
        }
    }

    const eluAfter = eventLoopUtilization(eluBefore);
    const memEnd = getMemoryMB();
    const rssEnd = getMemoryRSSMB();
    const avg = allLatencies.length
        ? allLatencies.reduce((a, b) => a + b, 0) / allLatencies.length
        : 0;
    const sorted = [...allLatencies].sort((a, b) => a - b);
    const p95Index = Math.ceil(sorted.length * 0.95) - 1;
    const p95 = sorted[p95Index] || 0;

    console.log(`✅ Успешно: ${allLatencies.length}`);
    console.log(`❌ Ошибок: ${errors.length}`);
    if (errors.length) {
        console.log(`❌ Ошибки: ${errors.slice(0, 3)}`);
    }
    console.log(`❌ Ошибок Bot: ${errorsBot.length}`);
    if (errorsBot.length) {
        console.log('Ошибки:');
        console.log(errorsBot.slice(0, 3));
    }
    console.log(`🕒 Среднее время: ${avg.toFixed(2)} мс`);
    console.log(`📈 p95 (время ответа): ${p95.toFixed(2)} мс`);
    console.log(`💾 Память: ${memStart} → ${memEnd} МБ (+${memEnd - memStart})`);
    console.log(`💾 rss: ${rssStart} → ${rssEnd} МБ (+${rssEnd - rssStart})`);

    console.log(`📊 Event Loop Utilization:`);
    console.log(`   Active time: ${eluAfter.active.toFixed(2)} ms`);
    console.log(`   idle:  ${eluAfter.idle.toFixed(2)} ms`);
    console.log(`   Utilization: ${(eluAfter.utilization * 100).toFixed(1)}%`);
    return {
        success: errors.length === 0 && errorsBot.length === 0,
        latencies: allLatencies,
        errors,
        avg,
        p95,
        memDelta: memEnd - memStart,
    };
}

const RPS = [];

// Один таймер на всю пачку. Микрозадачи могут отложить вызов таймера за дедлайн.
async function waitBatch(promises, start, timeoutMs) {
    const timeout = () => new Error(`Таймаут ${timeoutMs} мс`);
    let timer;
    try {
        const results = await Promise.race([
            Promise.all(promises),
            new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(timeout()),
                    Math.max(0, timeoutMs - (performance.now() - start)),
                );
            }),
        ]);
        if (performance.now() - start > timeoutMs) throw timeout();
        return results;
    } finally {
        clearTimeout(timer);
    }
}

// ───────────────────────────────────────
// 2. Тест кратковременного всплеска (burst)
// ───────────────────────────────────────
async function burstTest(count = 5, timeoutMs = 10_000) {
    global.gc();

    const predicted = predictMemoryUsage(COMMAND_COUNT);
    const available = getAvailableMemoryMB();
    if (predicted > available * 0.9) {
        console.log(
            `⚠️ Недостаточно памяти для теста (${count} одновременных запросов с ${COMMAND_COUNT} командами).`,
        );
        return { status: false, outMemory: true };
    }
    // Реплики и точка отсчёта памяти — после их подготовки.
    const requests = makeRequests('hit', count);
    const memStart = getMemoryMB();
    const rssStart = getMemoryRSSMB();
    const start = performance.now();

    console.log(`\n🔥 Burst-тест: ${count} параллельных вызовов`);
    let isMess = false;
    const eluBefore = eventLoopUtilization();

    const promises = Array.from({ length: count }, (_, index) => {
        if (index % 256 === 0 && getMemoryMB() > 3700) isMess = true;
        return isMess ? null : run(requests[index]);
    });
    try {
        const results = await waitBatch(promises, start, timeoutMs);
        const totalMs = Number(performance.now() - start);
        const eluAfter = eventLoopUtilization(eluBefore);
        const invalid = results.filter((r) => {
            return !validateResult(r);
        });
        if (invalid.length > 0) {
            throw new Error(`Получено ${invalid.length} некорректных результатов`);
        }
        const memEnd = getMemoryMB();
        const rssEnd = getMemoryRSSMB();
        const rps = (results.length / (totalMs / 1000)).toFixed(0);

        console.log(`✅ Успешно: ${results.length}`);
        console.log(`❌ Ошибок Bot: ${errorsBot.length}`);
        if (errorsBot.length) {
            console.log(errorsBot.slice(0, 3));
        }
        console.log(`🕒 Общее время: ${totalMs.toFixed(1)} мс`);
        console.log(`   Время на 1 команду: ${(totalMs / count).toFixed(6)} мс`);
        console.log(`   RPS: ${rps} запросов/сек`);
        console.log(`💾 Память: ${memStart} → ${memEnd} МБ (+${memEnd - memStart})`);
        console.log(`   RSS: ${rssStart} → ${rssEnd} МБ (+${rssEnd - rssStart})`);

        console.log(`📊 Event Loop Utilization:`);
        console.log(`   Active time: ${eluAfter.active.toFixed(2)} ms`);
        console.log(`   idle:  ${eluAfter.idle.toFixed(2)} ms`);
        console.log(`   Utilization: ${(eluAfter.utilization * 100).toFixed(1)}%`);

        RPS.push(Math.floor(count / (totalMs / 1000)));

        global.gc();
        return { success: errorsBot.length === 0, duration: totalMs, memDelta: memEnd - memStart };
    } catch (err) {
        const memEnd = getMemoryMB();
        console.error(`💥 Ошибка:`, err.message || err);
        console.log(`💾 Память: ${memStart} → ${memEnd} МБ (+${memEnd - memStart})`);
        global.gc();
        return { success: false, error: err.message || err, memDelta: memEnd - memStart };
    }
}

// Раз в какое время писать лог с потреблением ресурсов
const LOG_DURATION = 60 * 30 * 1000;

async function sequentialThroughputTest(durationSeconds = 10) {
    console.log(
        `\n📊 Тест последовательной пропускной способности (${durationSeconds} секунд)\nПокажет сколько запросов может обработать один поток за ${durationSeconds} секунд`,
    );

    // Пул реплик готов до старта: в замере только обработка.
    const requests = makeRequests('hit', 10000);
    let next = 0;
    const startTime = Date.now();
    const headStart = getMemoryMB();
    const rssStart = getMemoryRSSMB();
    let totalRequests = 0;
    let nextLog = LOG_DURATION;

    // Запускаем непрерывный поток запросов
    while (Date.now() - startTime < durationSeconds * 1000) {
        await run(requests[next++ % requests.length]);
        totalRequests++;
        if (totalRequests % 1024 === 0) await new Promise((resolve) => setImmediate(resolve));
        const dur = Date.now() - startTime;
        if (dur >= nextLog) {
            nextLog += LOG_DURATION;
            const thisMem = getMemoryMB();
            const thisRSS = getMemoryRSSMB();
            console.log(
                `Используется памяти:\n --- на начало теста: ${headStart}MB\n --- текущее        : ${thisMem}MB\n --- разницы        : ${thisMem - headStart}MB\nRSS:\n --- на начало теста: ${rssStart}MB\n --- текущее        : ${thisRSS}MB\n --- разницы        : ${thisRSS - rssStart}МБ\n`,
            );
        }
    }
    const totalTime = (Date.now() - startTime) / 1000;
    const totalMem = getMemoryMB() - headStart;
    const totalRss = getMemoryRSSMB() - rssStart;
    const avgRPS = totalRequests / totalTime;

    console.log(`Всего запросов: ${totalRequests}`);
    console.log(`Общее время: ${totalTime.toFixed(2)} сек`);
    console.log(`В среднем на 1 запрос: ${((totalTime / totalRequests) * 1000).toFixed(6)} мс`);
    console.log(
        `Средняя пропускная способность (последовательно): ${avgRPS.toFixed(0)} запросов/сек`,
    );
    console.log(`RSS: ${totalRss}МБ`);
    console.log(`Потребление памяти: ${totalMem}МБ`);
    return avgRPS;
}

async function realisticTest() {
    console.log(
        '🧪 Реалистичный тест который эмулирует работу приложения в условиях сервера\n' +
            '(получение запроса -> привод его к корректному виду -> логика приложения -> отдача результата)',
    );
    const start = performance.now();

    const iterations = 10000;
    const results = [];

    for (let i = 0; i < iterations; i++) {
        const start = performance.now();

        const id = i % COMMAND_COUNT;
        const command = PHRASES[id % PHRASES.length] + '_' + Math.floor(id / PHRASES.length);
        // 1. Создаем объект запроса
        const requestObj = {
            meta: {
                locale: 'ru-Ru',
                timezone: 'UTC',
                client_id: 'local',
                interfaces: { screen: true },
            },
            session: {
                message_id: 1,
                session_id: `s_${Date.now()}`,
                skill_id: 'stress',
                user_id: `user_${i}`,
                new: true,
            },
            request: {
                command: command,
                original_utterance: command,
            },
            state: { session: {} },
            version: '1.0',
        };

        // Этот сценарий сериализует запрос и ответ внутри замера — так же, как сервер.
        const result = await bot.run(T_ALISA, JSON.stringify(requestObj));
        if (!validateResult(result)) throw new Error('Пустой ответ');
        JSON.stringify(result);

        const duration = performance.now() - start;
        results.push(duration);
    }

    const totalTime = performance.now() - start;
    const avg = results.reduce((a, b) => a + b, 0) / results.length;
    const rps = (iterations / totalTime) * 1000;

    console.log(`   Итераций: ${iterations}`);
    console.log(`   Среднее время: ${avg.toFixed(2)} мс`);
    console.log(`   Общее время: ${totalTime.toFixed(6)} мс`);
    console.log(`   Реалистичный RPS: ${rps.toFixed(0)}`);

    return rps;
}

// Тест с fallback (*) командой
async function fallbackTest() {
    console.log(
        '🧪 Тест с fallback командами (неизвестные запросы)\n' +
            'Проверяет сценарий, когда все запросы пользователя не удалось найти среди команд',
    );

    // Пул реплик готов до старта и ходит по кругу.
    const requests = makeRequests('fallback', 10000);
    const results = [];
    const iterations = 50000;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
        const request = requests[i % requests.length];
        const startReq = performance.now();
        await run(request);
        results.push(performance.now() - startReq);
    }

    const totalTime = performance.now() - start;
    const avg = results.reduce((a, b) => a + b, 0) / results.length;
    const rps = (iterations / totalTime) * 1000;

    console.log(`   Fallback запросов: ${iterations}`);
    console.log(`   Общее время: ${totalTime.toFixed(2)} мс`);
    console.log(`   Среднее время: ${avg.toFixed(6)} мс`);
    console.log(`   Пропускная способность (последовательно): ${rps.toFixed(0)} запросов/сек`);

    return rps;
}

async function parallelFallbackTest(count = 30000, timeoutMs = 10_000) {
    global.gc();
    // Реплики и точка отсчёта памяти — после их подготовки.
    const requests = makeRequests('fallback', count);
    const memStart = getMemoryMB();
    const rssStart = getMemoryRSSMB();
    const start = performance.now();
    const eluBefore = eventLoopUtilization();

    const promises = requests.map((request) => run(request));
    try {
        const results = await waitBatch(promises, start, timeoutMs);
        const totalMs = Number(performance.now() - start);
        const eluAfter = eventLoopUtilization(eluBefore);
        const invalid = results.filter((r) => r?.response?.text !== 'fallback');
        if (invalid.length > 0) {
            throw new Error(`Получено ${invalid.length} некорректных результатов`);
        }
        const memEnd = getMemoryMB();
        const rssEnd = getMemoryRSSMB();
        const rps = (results.length / (totalMs / 1000)).toFixed(0);

        console.log(`\n🔥 Fallback burst-тест: ${count} параллельных вызовов`);
        console.log(`✅ Успешно: ${results.length}`);
        console.log(`❌ Ошибок Bot: ${errorsBot.length}`);
        if (errorsBot.length) console.log(errorsBot.slice(0, 3));
        console.log(`🕒 Общее время: ${totalMs.toFixed(1)} мс`);
        console.log(`   Время на 1 команду: ${(totalMs / count).toFixed(6)} мс`);
        console.log(`   RPS: ${rps} запросов/сек`);
        console.log(`💾 Память: ${memStart} → ${memEnd} МБ (+${memEnd - memStart})`);
        console.log(`   RSS: ${rssStart} → ${rssEnd} МБ (+${rssEnd - rssStart})`);
        console.log(`📊 Event Loop Utilization:`);
        console.log(`   Active time: ${eluAfter.active.toFixed(2)} ms`);
        console.log(`   idle:  ${eluAfter.idle.toFixed(2)} ms`);
        console.log(`   Utilization: ${(eluAfter.utilization * 100).toFixed(1)}%`);

        global.gc();
        return { success: errorsBot.length === 0, duration: totalMs, memDelta: memEnd - memStart };
    } catch (err) {
        const memEnd = getMemoryMB();
        console.error(`💥 Ошибка:`, err.message || err);
        console.log(`💾 Память: ${memStart} → ${memEnd} МБ (+${memEnd - memStart})`);
        global.gc();
        return { success: false, error: err.message || err, memDelta: memEnd - memStart };
    }
}

// ───────────────────────────────────────
// 3. Запуск всех тестов
// ───────────────────────────────────────
async function runAllTests() {
    const isWin = process.platform === 'win32';
    console.log('🚀 Запуск стресс-тестов для метода Bot.run()\n');
    // Тест 1: нормальная нагрузка
    const normal = await normalLoadTest(200, 1e3);
    if (!normal.success) {
        process.exitCode = 1;
        console.warn('⚠️  Нормальный тест завершился с ошибками');
    }
    errorsBot = [];
    const burst100 = await burstTest(100);
    if (!burst100.success) {
        process.exitCode = 1;
        console.warn('⚠️  Burst-тест (100) завершился с ошибками');
    }
    errorsBot = [];
    const burst1000 = await burstTest(1000);
    if (!burst1000.success) {
        process.exitCode = 1;
        console.warn('⚠️  Burst-тест (1000) завершился с ошибками');
    }
    errorsBot = [];
    let maxCommand = 1000;
    if (burst1000.success) {
        const startCount = 1000;
        for (let i = 1; i <= 20; i++) {
            const burst = await burstTest(startCount * i * 3);
            maxCommand = startCount * i * 3;
            if (!burst.success && !burst.outMemory) process.exitCode = 1;
            if (!burst.success || RPS[RPS.length - 1] < startCount * i * 3) {
                break;
            }
        }
    }

    console.log('');
    if (!(await parallelFallbackTest(Math.floor(maxCommand / 1.6))).success) process.exitCode = 1;
    console.log('');
    await fallbackTest();

    console.log('');
    await realisticTest();
    console.log('');
    await sequentialThroughputTest(3);
    console.log('');
    await sequentialThroughputTest(15);
    console.log('');

    // Для долгого теста запускаем тест на 1 минуту и на 48 часов
    if (process.argv.at(-1) === 'long') {
        await sequentialThroughputTest(60);
        console.log('');
        global.gc();
        await new Promise((resolve) => {
            setTimeout(resolve, 1000);
        });
        global.gc();
        await new Promise((resolve) => {
            setTimeout(resolve, 100);
        });
        global.gc();

        // Запускаем стресс тест на полную. Выжимаем тест на 48 часов.
        // Тест не должен упасть из-за нехватки ресурсов, а также потребление памяти должно быть в пределах нормы и не превышать 50мб
        await sequentialThroughputTest(60 * 60 * 48);
        console.log('');
    }
    if (!RPS.length || errorsBot.length) throw new Error('Стресс-тест завершился с ошибками');
    if (isWin) {
        console.log(
            '⚠️ Внимание: Node.js на Windows работает менее эффективно, чем на Unix-системах (Linux/macOS). Это может приводить к высокому потреблению памяти и замедлению обработки под нагрузкой.\n' +
                'Для корректной оценки производительности и использования в продакшене рекомендуется запускать приложение на сервере с Linux.',
        );
    }
    console.log('\n🏁 Тестирование завершено.');
    const rps = Math.floor(RPS.reduce((sum, value) => sum + value, 0) / RPS.length);
    console.log(`Средний RPS из burst тестов: ${rps}`);
    console.log('');
    console.log(
        '⚠️ Важно: данный тест измеряет производительность только ядра фреймворка в изолированной среде.\n' +
            'Запросы подготовлены заранее: в RPS входит обработка ядром, но не генерация и сериализация запроса.\n' +
            'В реальном production-сценарии итоговый RPS будет ниже из-за внешних факторов:\n' +
            '   • Ограничения сетевого стека (порты, TCP-соединения, обработка входящих запросов)\n' +
            '   • Накладные расходы HTTP-сервера (парсинг заголовков, тело запроса, сериализация ответа)\n' +
            '   • Время передачи данных между сервером и фреймворком\n' +
            '   • Работа с базой данных или внешними API (сетевые задержки, время выполнения запросов)\n' +
            '   • Фоновая нагрузка на сервер (другие процессы, сборка мусора, дисковая подсистема)\n' +
            '\n' +
            'Результаты теста показывают потенциал ядра — но не отражают полную цепочку обработки запроса в бою.',
    );
}

async function main() {
    try {
        await runAllTests();
    } finally {
        await bot.close();
        if (dbDir) rmSync(dbDir, { recursive: true, force: true });
    }
}
main().catch((err) => {
    console.error('❌ Критическая ошибка при запуске тестов:', err);
    process.exitCode = 1;
});
