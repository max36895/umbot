'use strict';
/**
 * Проверка повторной доставки long polling и защиты бизнес-записи от повторного
 * эффекта (задача D01). Запускаемый пример к разделу «Long polling и перезапуск»
 * в src/docs/deployment.md: обработчик фиксирует отметку (bot_id, update_id) и
 * бизнес-изменение одной транзакцией в PostgreSQL — повтор доставки применяет
 * бизнес-изменение один раз.
 *
 * Требуется PostgreSQL (внешняя БД с транзакциями) и пакет pg — они не входят
 * в зависимости umbot. Вариант подъёма БД:
 *   docker run -d --name umbot-pg -e POSTGRES_PASSWORD=umbot \
 *     -e POSTGRES_DB=umbot_restart -p 5432:5432 postgres:16
 *
 * Настройки — переменные окружения или live-test/.env:
 *   TELEGRAM_TOKEN=...    токен тестового бота (для --simulate не нужен)
 *   RESTART_PG=...        строка подключения, по умолчанию
 *                         postgres://postgres:umbot@localhost:5432/umbot_restart
 *   RESTART_BOT_ID=...    идентификатор бота в ключе защиты (по умолчанию restart-durable)
 *
 * Сценарий проверки (на отдельном тестовом боте, не на production-токене):
 *   node live-test/restart-durable.js --setup
 *   node live-test/restart-durable.js --pause-after-commit 60000
 *   # обработчик фиксирует транзакцию и ждёт 60 c: в это окно остановите процесс
 *   #   kill -TERM <pid>  — штатная остановка (обработчик доберёт паузу при shutdown)
 *   #   kill -9 <pid>     — авария после фиксации записи
 *   # затем запустите снова и отправьте боту сообщение ещё раз (или дождитесь
 *   # повтора неподтверждённой пачки): повтор виден в логах, бизнес-изменение
 *   # применяется один раз (метка «повтор — пропуск»).
 *   node live-test/restart-durable.js --pause-before-commit 60000
 *   # пауза ДО фиксации: авария в этом окне откатывает и отметку, и бизнес-изменение;
 *   # при повторе изменение применяется — это окно потери, а не дубля.
 *   node live-test/restart-durable.js --state   # содержимое таблиц
 *   node live-test/restart-durable.js --reset   # очистить таблицы
 *   node live-test/restart-durable.js --simulate
 *                                               # проверка защиты без Telegram и БД-гонки:
 *                                               # один update_id прогоняется дважды
 *
 * Все команды остановки направляйте только в этот тестовый процесс.
 */
const lib = require('./lib');

const DEFAULT_PG_URL = 'postgres://postgres:umbot@localhost:5432/umbot_restart';
const DEFAULT_BOT_ID = 'restart-durable';

const color = lib.color;

/** Окна управляемой паузы (мс): до фиксации транзакции и после неё. */
let pauseBeforeCommit = 0;
let pauseAfterCommit = 0;

/** Читает числовой аргумент вида `--pause-after-commit 60000`. */
function argNumber(args, name) {
    const raw = args[name];
    if (raw === undefined || raw === true) {
        return 0;
    }
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : 0;
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/** Пул подключений PostgreSQL; пакет pg — опциональная зависимость примера. */
async function getPool() {
    let pg;
    try {
        pg = require('pg');
    } catch {
        console.error(
            color.red(
                'Пакет pg не установлен: выполните `npm i --save-dev pg` в корне репозитория.',
            ),
        );
        process.exit(1);
    }
    const connectionString = process.env.RESTART_PG || DEFAULT_PG_URL;
    const pool = new pg.Pool({ connectionString });
    try {
        await pool.query('SELECT 1');
    } catch (e) {
        console.error(color.red(`PostgreSQL недоступен (${connectionString}): ${e.message}`));
        await pool.end();
        process.exit(1);
    }
    return pool;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS processed_updates (
    bot_id       text        NOT NULL,
    update_id    bigint      NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bot_id, update_id)
);
CREATE TABLE IF NOT EXISTS durable_notes (
    bot_id     text        NOT NULL,
    update_id  bigint      NOT NULL,
    note       text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bot_id, update_id)
);
`;

async function setup(pool) {
    await pool.query(SCHEMA);
    console.log(color.green('Таблицы созданы: processed_updates, durable_notes.'));
}

async function reset(pool) {
    await pool.query('TRUNCATE processed_updates, durable_notes');
    console.log(color.green('Таблицы очищены.'));
}

async function showState(pool) {
    const processed = await pool.query(
        'SELECT bot_id, update_id, processed_at FROM processed_updates ORDER BY processed_at',
    );
    const notes = await pool.query(
        'SELECT bot_id, update_id, note, created_at FROM durable_notes ORDER BY created_at',
    );
    console.log(`processed_updates (${processed.rowCount}):`);
    for (const row of processed.rows) {
        console.log(
            `  bot=${row.bot_id} update=${row.update_id} at=${row.processed_at.toISOString()}`,
        );
    }
    console.log(`durable_notes (${notes.rowCount}):`);
    for (const row of notes.rows) {
        console.log(
            `  bot=${row.bot_id} update=${row.update_id} note="${row.note}" at=${row.created_at.toISOString()}`,
        );
    }
}

/**
 * Бизнес-обработка одного обновления: отметка (bot_id, update_id) и бизнес-изменение
 * фиксируются ОДНОЙ транзакцией. Повтор доставки получает уже занятый ключ защиты
 * и пропускает бизнес-изменение.
 * @param {import('pg').Pool} pool Пул подключений
 * @param {string} botId Идентификатор бота
 * @param {number|string} updateId Идентификатор обновления платформы
 * @param {string} note Текст бизнес-изменения
 * @returns {Promise<'applied'|'repeated'>} applied — изменение применено; repeated — повтор, пропуск
 */
async function processUpdate(pool, botId, updateId, note) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const guard = await client.query(
            'INSERT INTO processed_updates (bot_id, update_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING update_id',
            [botId, updateId],
        );
        if (guard.rowCount === 0) {
            // Ключ уже занят: событие обработано ранее — бизнес-изменение не повторяем.
            await client.query('COMMIT');
            return 'repeated';
        }
        if (pauseBeforeCommit > 0) {
            console.log(`Пауза до фиксации ${pauseBeforeCommit} мс: окно аварии (до COMMIT)`);
            await sleep(pauseBeforeCommit);
        }
        await client.query(
            'INSERT INTO durable_notes (bot_id, update_id, note) VALUES ($1, $2, $3) ON CONFLICT (bot_id, update_id) DO NOTHING',
            [botId, updateId, note],
        );
        await client.query('COMMIT');
        return 'applied';
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
}

/** Обработчик сообщения: защита записи + управляемая пауза после фиксации. */
function registerCommand(bot, pool, botId) {
    bot.addCommand('durable', [/.*/s], async (_text, ctx) => {
        const updateId = ctx.requestObject?.update_id;
        if (updateId === undefined || updateId === null) {
            ctx.text = 'Обновление без update_id — не могу защитить запись.';
            return;
        }
        let result;
        try {
            result = await processUpdate(pool, botId, updateId, `note ${new Date().toISOString()}`);
        } catch (e) {
            console.error(color.red(`Ошибка обработки update ${updateId}: ${e.message}`));
            ctx.text = 'Ошибка записи в БД.';
            return;
        }
        console.log(
            result === 'repeated'
                ? color.yellow(
                      `Повтор доставки update ${updateId}: бизнес-изменение пропущено (уже зафиксировано).`,
                  )
                : color.green(`Update ${updateId}: бизнес-изменение применено.`),
        );
        ctx.text =
            result === 'repeated'
                ? `Повтор ${updateId} — без второго изменения.`
                : `Принято: ${updateId}.`;
        if (pauseAfterCommit > 0) {
            console.log(
                `Пауза после фиксации ${pauseAfterCommit} мс: окно для SIGTERM/SIGKILL (pid ${process.pid})`,
            );
            await sleep(pauseAfterCommit);
        }
    });
}

/** Основной режим: Telegram long polling + запись в PostgreSQL. */
async function runBot(pool) {
    const { core, plugins } = lib.loadUmbot();
    const token = process.env.TELEGRAM_TOKEN;
    if (!token) {
        console.error(
            color.red('TELEGRAM_TOKEN не задан (live-test/.env или переменная окружения).'),
        );
        process.exit(1);
    }
    const botId = process.env.RESTART_BOT_ID || DEFAULT_BOT_ID;
    const bot = new core.Bot();
    bot.setLogger({
        log: (m) => console.log(String(m)),
        warn: (m) => console.warn(color.yellow(String(m))),
        error: (m) => console.error(color.red(String(m))),
    });
    bot.use(new plugins.TelegramAdapter(token));
    registerCommand(bot, pool, botId);

    console.log(`Бот запущен. PID для остановки: ${process.pid}`);
    console.log(
        'Отправьте сообщение в чат с ботом, затем в окне паузы остановите процесс и запустите снова.',
    );
    await bot.startPolling({ platforms: ['telegram'] });
}

/** Проверка защиты без Telegram: один и тот же update_id прогоняется дважды. */
async function simulate(pool) {
    const botId = process.env.RESTART_BOT_ID || DEFAULT_BOT_ID;
    const updateId = Date.now();
    console.log(`update_id=${updateId}, bot_id=${botId}`);
    const first = await processUpdate(pool, botId, updateId, 'simulate #1');
    const second = await processUpdate(pool, botId, updateId, 'simulate #2');
    console.log(`Первый прогон: ${color.green(first)} (ожидается applied).`);
    console.log(`Повтор: ${color.yellow(second)} (ожидается repeated).`);
    if (first !== 'applied' || second !== 'repeated') {
        console.error(color.red('Защита от дублей работает не так, как описано в документации.'));
        process.exitCode = 1;
    }
    await showState(pool);
}

async function main() {
    lib.loadEnv();
    const args = lib.parseArgs(process.argv.slice(2));
    pauseBeforeCommit = argNumber(args, 'pause-before-commit');
    pauseAfterCommit = argNumber(args, 'pause-after-commit');

    const pool = await getPool();
    try {
        if (args.setup) {
            await setup(pool);
        } else if (args.reset) {
            await reset(pool);
        } else if (args.state) {
            await showState(pool);
        } else if (args.simulate) {
            await simulate(pool);
        } else {
            await runBot(pool);
        }
    } finally {
        await pool.end();
    }
}

main().catch((e) => {
    console.error(color.red(e.stack || e.message));
    process.exitCode = 1;
});
