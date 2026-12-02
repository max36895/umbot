/**
 * Сравнение диспетчеризации и Bot.run без сети и БД.
 * Запуск: node benchmark/comparison/beforeCommand.js [--baseline путь/к/dist]
 * Исходная сборка необязательна; каждый образец прогревается в отдельном процессе.
 */
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');

const ROUNDS = 7;
const DIRECT_ITERATIONS = 2_000_000;
const TURN_ITERATIONS = 150_000;
const logger = { log() {}, warn() {}, error() {} };

/** Измеряет реальную выбранную команду и проверяет, что callback выполнен. */
async function sample(root, mode) {
    const { Bot, BotController, AppContext } = require(path.join(root, 'index.js'));
    const { permissionGuard, commandPermissionGuard, permissionMap } = require(
        path.join(root, 'middleware.js'),
    );
    class Controller extends BotController {
        action() {}
    }
    const app = new AppContext();
    app.setLogger(logger);
    app.command.addCommand('ping', ['ping'], () => {});
    const ctx = new Controller(app);
    ctx.userCommand = 'ping';
    if (mode === 'sync') {
        app.addCommandGuard(() => true);
    }
    for (let i = 0; i < 100_000; i++) ctx.run();
    const directStart = performance.now();
    for (let i = 0; i < DIRECT_ITERATIONS; i++) ctx.run();
    const directNs = ((performance.now() - directStart) * 1e6) / DIRECT_ITERATIONS;

    const bot = new Bot().setLogger(logger).initBotController(Controller);
    bot.use({
        platformName: 'bench',
        isVoice: false,
        limit: null,
        init(context) {
            context.platforms.bench = this;
        },
        setQueryData(_query, controller) {
            controller.userId = 'user';
            controller.messageId = 1;
            controller.userCommand = 'ping';
            return true;
        },
        getContent() {
            return 'ok';
        },
        isLocalStorage() {
            return false;
        },
        getLocalStorage() {
            return null;
        },
        setLocalStorage() {},
        getRatingContext() {
            return 'ok';
        },
        updateTimeStart() {},
        getProcessingTime() {
            return 0;
        },
        isPlatformOnQuery() {
            return true;
        },
        send() {
            return 'ok';
        },
        getQueryExample() {
            return {};
        },
    });
    let hit = false;
    bot.addCommand('ping', ['ping'], () => {
        hit = true;
    });
    if (mode === 'sync') bot.beforeCommand(() => true);
    if (mode === 'async') bot.beforeCommand(async () => true);
    if (mode === 'policy') {
        const options = {
            getPermissions: () => ['read'],
            required: permissionMap({ ping: 'read' }),
        };
        if (commandPermissionGuard) bot.beforeCommand(commandPermissionGuard(options));
        else bot.use(permissionGuard(options));
    }
    await bot.run('bench', {});
    if (!hit) throw new Error('В сценарии не выполняется команда ping.');
    for (let i = 0; i < 20_000; i++) await bot.run('bench', {});
    const turnStart = performance.now();
    for (let i = 0; i < TURN_ITERATIONS; i++) await bot.run('bench', {});
    const turnNs = ((performance.now() - turnStart) * 1e6) / TURN_ITERATIONS;
    await bot.close();
    return { directNs: mode === 'off' || mode === 'sync' ? directNs : null, turnNs };
}

function median(values) {
    return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

function compare() {
    const root = path.resolve(__dirname, '../../dist');
    const cases = [
        ['off', root, 'off'],
        ['sync', root, 'sync'],
        ['async', root, 'async'],
        ['policy', root, 'policy'],
    ];
    const baselineIndex = process.argv.indexOf('--baseline');
    if (baselineIndex !== -1) {
        if (!process.argv[baselineIndex + 1]) throw new Error('--baseline требует путь к сборке.');
        const baseline = path.resolve(process.argv[baselineIndex + 1]);
        cases.unshift(['before', baseline, 'off'], ['beforePolicy', baseline, 'policy']);
    }
    const samples = Object.fromEntries(cases.map(([name]) => [name, []]));
    for (let round = 0; round < ROUNDS; round++) {
        const order = round % 2 ? cases.slice().reverse() : cases;
        for (const [name, directory, mode] of order) {
            samples[name].push(
                JSON.parse(
                    execFileSync(process.execPath, [__filename, '--worker', directory, mode], {
                        encoding: 'utf8',
                    }),
                ),
            );
        }
    }
    const medians = Object.fromEntries(
        Object.entries(samples).map(([name, values]) => [
            name,
            {
                directNs:
                    values[0].directNs === null
                        ? null
                        : median(values.map((value) => value.directNs)),
                turnNs: median(values.map((value) => value.turnNs)),
            },
        ]),
    );
    process.stdout.write(
        JSON.stringify(
            { node: process.version, cpu: os.cpus()[0]?.model, medians, samples },
            null,
            2,
        ) + '\n',
    );
}

if (process.argv[2] === '--worker') {
    sample(path.resolve(process.argv[3]), process.argv[4]).then(
        (result) => process.stdout.write(JSON.stringify(result)),
        (error) => {
            process.stderr.write(String(error.stack) + '\n');
            process.exitCode = 1;
        },
    );
} else {
    compare();
}
