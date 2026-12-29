const { spawnSync } = require('node:child_process');
const Module = require('node:module');
const path = require('node:path');

const root = path.join(__dirname, '..');
const runs = 7;
// Запас относительно медиан Node 20/24 на Windows учитывает разброс CI.
const scenarios = [
    { args: ['plain', 'umbot'], maxMs: 8, maxLoads: 1 },
    { args: ['plain', 'umbot/plugins'], maxMs: 8, maxLoads: 1 },
    { args: ['min'], maxMs: 135, maxLoads: 200 },
    {
        args: ['plain', 'dist/plugins/platforms/Telegram/Adapter.js'],
        maxMs: 90,
        maxLoads: 90,
    },
];

function measure(mode, entry) {
    const observed = [];
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        const start = process.hrtime.bigint();
        const value = load.call(this, request, parent, isMain);
        observed.push({ request, ms: Number(process.hrtime.bigint() - start) / 1e6 });
        return value;
    };

    const start = process.hrtime.bigint();
    let result;
    try {
        if (mode === 'min') {
            const { Bot } = require('umbot');
            const { TelegramAdapter } = require('umbot/plugins');
            const beforeBot = process.hrtime.bigint();
            new Bot()
                .use(new TelegramAdapter())
                .setAppConfig({ json: './data', isLocalStorage: true });
            const end = process.hrtime.bigint();
            result = {
                entry: 'min',
                fullpath_us: Number(end - start) / 1e3,
                setup_us: Number(end - beforeBot) / 1e3,
            };
        } else {
            require(entry);
            result = { entry, require_ms: Number(process.hrtime.bigint() - start) / 1e6 };
        }
    } finally {
        Module._load = load;
    }
    return {
        ...result,
        node: process.version,
        loads: observed.length,
        top5: observed.sort((a, b) => b.ms - a.ms).slice(0, 5),
    };
}

function elapsedMs(sample) {
    return sample.require_ms ?? sample.fullpath_us / 1e3;
}

function measureScenario(args, count) {
    const samples = [];
    for (let i = 0; i < count; i++) {
        const child = spawnSync(process.execPath, [__filename, ...args], {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
        });
        if (child.error) throw child.error;
        if (child.status !== 0) {
            throw new Error(`${args.join(' ')}: ${child.stderr || child.signal || child.status}`);
        }
        samples.push(JSON.parse(child.stdout));
    }
    const times = samples.map(elapsedMs);
    samples.sort((a, b) => elapsedMs(a) - elapsedMs(b));
    return { ...samples[Math.floor(count / 2)], samples_ms: times };
}

function runSeries(count, check) {
    for (const { args, maxMs, maxLoads } of scenarios) {
        const result = measureScenario(args, count);
        console.log(JSON.stringify(check ? { ...result, maxMs, maxLoads } : result));
        if (check && (elapsedMs(result) > maxMs || result.loads > maxLoads)) {
            console.error(
                `${args.join(' ')}: медиана ${elapsedMs(result).toFixed(2)} мс (предел ${maxMs}), ` +
                    `${result.loads} вызовов Module._load (предел ${maxLoads}).`,
            );
            process.exitCode = 1;
        }
    }
}

const [mode, input] = process.argv.slice(2);
if ((mode === 'min' && input === undefined) || (mode === 'plain' && input)) {
    const isPackage = input === 'umbot' || input?.startsWith('umbot/');
    const entry = isPackage ? input : input && path.resolve(input);
    console.log(JSON.stringify(measure(mode, entry)));
} else if (mode === 'sample' && (input === undefined || input === 'first')) {
    runSeries(input === 'first' ? 1 : runs, false);
} else if (mode === 'check' && input === undefined) {
    runSeries(runs, true);
} else {
    console.error(
        'Использование: node benchmark/cold-start.cjs plain <путь> | min | sample [first] | check',
    );
    process.exitCode = 1;
}
