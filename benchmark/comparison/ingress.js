// Сравнение двух сборок на пустом JSON-вебхуке, без сети и auto-reply.
// node --expose-gc benchmark/comparison/ingress.js <baseline-dist> [current-dist]
const { EventEmitter } = require('node:events');
const { resolve } = require('node:path');
const { performance } = require('node:perf_hooks');

const ITERATIONS = 500_000;
const WARMUP = 200_000;
const ROUNDS = 7;
const BODY = Buffer.from('{"bench":true}');

function createBot(dist) {
    const { Bot, BotController } = require(resolve(dist, 'index.js'));
    const { BasePlatformAdapter } = require(resolve(dist, 'plugins.js'));
    class Controller extends BotController {
        action() {
            this.skipAutoReply = true;
        }
    }
    class Adapter extends BasePlatformAdapter {
        platformName = 'bench';
        isVoice = false;

        isPlatformOnQuery(query) {
            return query.bench === true;
        }

        setQueryData(_query, controller) {
            controller.userId = '42';
            controller.userCommand = 'bench';
            return true;
        }

        getContent() {
            return 'ok';
        }
    }
    const bot = new Bot();
    bot.setLogger({ log() {}, warn() {}, error() {} });
    bot.use(new Adapter());
    bot.initBotController(Controller);
    return bot;
}

async function measure(bot, iterations) {
    let failures = 0;
    const started = performance.now();
    for (let i = 0; i < iterations; i++) {
        const req = new EventEmitter();
        Object.assign(req, { method: 'POST', headers: {}, socket: {} });
        const res = {
            statusCode: 0,
            writableEnded: false,
            setHeader() {},
            end(body) {
                if (this.statusCode !== 200 || body !== 'ok') {
                    failures++;
                }
                this.writableEnded = true;
            },
        };
        queueMicrotask(() => {
            req.emit('data', BODY);
            req.emit('end');
        });
        await bot.webhookHandle(req, res);
        if (!res.writableEnded) {
            failures++;
        }
    }
    const elapsed = performance.now() - started;
    if (failures) {
        throw new Error(`Некорректные HTTP-ответы в замере: ${failures}`);
    }
    return (elapsed * 1000) / iterations;
}

function median(values) {
    return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function main() {
    const baselineDist = process.argv[2];
    if (!baselineDist) {
        throw new Error(
            'Укажите baseline dist: node benchmark/comparison/ingress.js <baseline-dist> [current-dist]',
        );
    }
    const baseline = createBot(baselineDist);
    const current = createBot(process.argv[3] || resolve(__dirname, '../../dist'));
    try {
        await measure(baseline, WARMUP);
        await measure(current, WARMUP);
        const before = [];
        const after = [];
        for (let round = 0; round < ROUNDS; round++) {
            if (round % 2) {
                after.push(await measure(current, ITERATIONS));
                before.push(await measure(baseline, ITERATIONS));
            } else {
                before.push(await measure(baseline, ITERATIONS));
                after.push(await measure(current, ITERATIONS));
            }
        }
        const baselineUs = median(before);
        const currentUs = median(after);
        process.stdout.write(
            JSON.stringify(
                {
                    node: process.version,
                    iterations: ITERATIONS,
                    warmup: WARMUP,
                    rounds: ROUNDS,
                    baselineUs,
                    currentUs,
                    ratio: currentUs / baselineUs,
                    before,
                    after,
                },
                null,
                2,
            ) + '\n',
        );
    } finally {
        await Promise.all([baseline.close(), current.close()]);
    }
}

main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
});
