// Сравнение одной и той же обработки с baseline, off, minimal и trace.
// DIAGNOSTICS_DIST задаёт dist исходной версии; DIAGNOSTICS_ITERATIONS — размер серии.
const path = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const root = path.resolve(process.env.DIAGNOSTICS_DIST || path.join(__dirname, '../dist'));
const { Bot, BotController } = require(root);
const { TelegramAdapter } = require(path.join(root, 'plugins'));
const iterations = Number(process.env.DIAGNOSTICS_ITERATIONS || 100000);
let handled = 0;
let invalidResponses = 0;
let responses = 0;

class Controller extends BotController {
    action() {
        handled++;
        this.text = 'ok';
        this.skipAutoReply = true;
    }
}

function update() {
    return {
        update_id: 1,
        message: {
            message_id: 1,
            from: { id: 42, first_name: 'U' },
            chat: { id: 42, type: 'private' },
            text: 'hello',
        },
    };
}

function webhook(bot, query) {
    const body = JSON.stringify(query);
    const req = Readable.from([body]);
    req.method = 'POST';
    req.url = '/telegram';
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = new EventEmitter();
    res.writableEnded = false;
    res.setHeader = () => {};
    res.writeHead = () => {};
    res.end = (body) => {
        responses++;
        if (res.statusCode !== 200 || body !== 'ok') {
            invalidResponses++;
        }
        res.writableEnded = true;
    };
    return bot.webhookHandle(req, res);
}

async function sample(mode, scenario) {
    const bot = new Bot().use(new TelegramAdapter());
    bot.initBotController(Controller);
    bot.setAppMode('strict_prod');
    bot.setLogger({
        log() {},
        warn() {},
        error() {},
        ...(scenario === 'metrics' || scenario === 'hooks' ? { metric() {} } : {}),
    });
    if (mode !== 'baseline') {
        bot.setAppConfig({
            diagnostics: {
                enabled: mode !== 'off',
                trace: mode === 'trace',
                slowRequestMs: 0,
                slowStepMs: 0,
            },
        });
    }
    if (scenario === 'hooks' && mode !== 'baseline') {
        bot.onDiagnostic(() => {});
    }
    const query = update();
    const run =
        scenario === 'webhook'
            ? () => {
                  query.update_id++;
                  return webhook(bot, query);
              }
            : () => bot.run('telegram', query);
    const count = scenario === 'webhook' ? Math.floor(iterations / 10) : iterations;
    const warmup = Number(
        process.env.DIAGNOSTICS_WARMUP || (scenario === 'webhook' ? 20000 : 10000),
    );
    const before = handled;
    const responsesBefore = responses;
    for (let i = 0; i < warmup; i++) {
        await run();
    }
    const started = performance.now();
    for (let i = 0; i < count; i++) {
        await run();
    }
    const us = ((performance.now() - started) * 1000) / count;
    await bot.close();
    if (
        handled - before !== warmup + count ||
        invalidResponses ||
        (scenario === 'webhook' && responses - responsesBefore !== warmup + count)
    ) {
        throw new Error('Стенд: не каждый запрос выполнил action и получил корректный ответ.');
    }
    return us;
}

async function main() {
    const modes = process.env.DIAGNOSTICS_MODE
        ? [process.env.DIAGNOSTICS_MODE]
        : process.env.DIAGNOSTICS_DIST
          ? ['baseline']
          : ['off', 'minimal', 'trace'];
    const results = {};
    const scenarios = process.env.DIAGNOSTICS_SCENARIO
        ? [process.env.DIAGNOSTICS_SCENARIO]
        : ['run', 'metrics', 'hooks', 'webhook'];
    for (const scenario of scenarios) {
        results[scenario] = {};
        for (const mode of modes) {
            const values = [];
            for (let i = 0; i < Number(process.env.DIAGNOSTICS_SAMPLES || 7); i++) {
                values.push(await sample(mode, scenario));
            }
            values.sort((a, b) => a - b);
            results[scenario][mode] = {
                medianUs: values[Math.floor(values.length / 2)],
                samplesUs: values,
            };
        }
    }
    console.log(JSON.stringify({ node: process.version, iterations, results }, null, 2));
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
