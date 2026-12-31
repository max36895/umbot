const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync, statSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { parseArgs } = require('node:util');

const root = path.join(__dirname, '../..');
const rounds = 11;
const commands = 50;
const query = `cmd_${Math.floor(commands / 2)}_`;
const warmup = 25_000;
const updates = 10_000;
const platforms = {
    telegram: { adapter: 'TelegramAdapter', packages: ['grammy'], setup: setupTelegram },
    vk: { adapter: 'VkAdapter', packages: ['vk-io', '@vk-io/hear'], setup: setupVk },
    alisa: { adapter: 'AlisaAdapter', packages: ['yandex-dialogs-sdk'], setup: setupAlisa },
};

function registerCommands(register) {
    for (let i = 0; i < commands; i++) {
        register(`cmd_${i}_`);
    }
}

function setupTelegram(hit) {
    const { Bot } = require('grammy');
    const bot = new Bot('1:t', {
        botInfo: { id: 1, is_bot: true, first_name: 'Bench', username: 'bench_bot' },
    });
    registerCommands((slot) => bot.hears(new RegExp(slot), hit));
    return { run: (update) => bot.handleUpdate(update) };
}

function setupVk(hit) {
    const { VK } = require('vk-io');
    const { HearManager } = require('@vk-io/hear');
    const vk = new VK({ token: 't', apiMode: 'sequential', pollingGroupId: 1 });
    const hear = new HearManager();
    registerCommands((slot) => hear.hear(new RegExp(slot), hit));
    vk.updates.on('message_new', hear.middleware);
    return { run: (update) => vk.updates.handleWebhookUpdate(update) };
}

function setupAlisa(hit) {
    const { Alice, Reply } = require('yandex-dialogs-sdk');
    const alice = new Alice();
    registerCommands((slot) =>
        alice.command(new RegExp(slot), () => {
            hit();
            return Reply.text('ok');
        }),
    );
    return { run: (update) => alice.handleRequest(update) };
}

function setupUmbot(load, platform, hit) {
    const { Bot } = load('umbot');
    const Adapter = load('umbot/plugins')[platforms[platform].adapter];
    const adapter =
        platform === 'vk' ? new Adapter('t', { vk_load_user_info: false }) : new Adapter();
    const bot = new Bot(platform).use(adapter).setAppConfig({ isLocalStorage: false });
    bot.setLogger({ log() {}, warn() {}, error() {} });
    registerCommands((slot) =>
        bot.addCommand(slot, [slot], (_command, controller) => {
            hit();
            if (platform === 'alisa') {
                controller.text = 'ok';
            } else {
                controller.skipAutoReply = true;
            }
        }),
    );
    return { run: (update) => bot.run(platform, update), close: () => bot.close() };
}

function makeUpdate(platform, fixture, id) {
    switch (platform) {
        case 'telegram':
            return {
                ...fixture,
                update_id: id,
                message: { ...fixture.message, message_id: id, text: query },
            };
        case 'vk':
            return {
                ...fixture,
                object: {
                    ...fixture.object,
                    message: {
                        ...fixture.object.message,
                        id,
                        conversation_message_id: id,
                        text: query,
                    },
                },
            };
        case 'alisa':
            return {
                ...fixture,
                session: { ...fixture.session, message_id: id },
                request: {
                    ...fixture.request,
                    command: query,
                    original_utterance: query,
                    nlu: { ...fixture.request.nlu, tokens: [query] },
                },
            };
    }
}

function percentile(values, p) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * p) - 1];
}

async function measure(platform, packageRoot) {
    const fixture = JSON.parse(
        readFileSync(
            path.join(root, 'tests/Platforms/fixtures', platform, 'text-message.json'),
            'utf8',
        ),
    );
    const firstUpdate = makeUpdate(platform, fixture, 1);
    const load = packageRoot && createRequire(path.join(packageRoot, 'package.json'));
    let handled = 0;
    let networkCalls = 0;
    const hit = () => {
        handled++;
    };
    globalThis.fetch = () => {
        networkCalls++;
        throw new Error('В офлайн-замере произошёл сетевой вызов');
    };

    const start = process.hrtime.bigint();
    const { run, close } = load ? setupUmbot(load, platform, hit) : platforms[platform].setup(hit);
    const ready = process.hrtime.bigint();
    try {
        const reply = await run(firstUpdate);
        const first = process.hrtime.bigint();
        assert.equal(handled, 1, 'Обработчик должен сработать на первом апдейте');
        if (platform === 'alisa') {
            assert.equal(reply.response.text, 'ok');
        }
        for (let i = 0; i < warmup; i++) {
            await run(makeUpdate(platform, fixture, i + 2));
        }
        const samples = [];
        for (let i = 0; i < updates; i++) {
            const update = makeUpdate(platform, fixture, warmup + i + 2);
            const turn = process.hrtime.bigint();
            await run(update);
            samples.push(Number(process.hrtime.bigint() - turn) / 1000);
        }
        assert.equal(handled, 1 + warmup + updates, 'Каждый апдейт должен вызвать обработчик');
        assert.equal(networkCalls, 0);
        return {
            ready_ms: Number(ready - start) / 1e6,
            first_ms: Number(first - start) / 1e6,
            warm_p50_us: percentile(samples, 0.5),
            warm_p95_us: percentile(samples, 0.95),
        };
    } finally {
        await close?.();
    }
}

function runSample(platform, packageRoot) {
    const result = spawnSync(process.execPath, [__filename, '--worker', platform, packageRoot], {
        cwd: root,
        encoding: 'utf8',
        timeout: 60_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${platform} ${packageRoot || 'competitor'}: ${result.stderr}`);
    return JSON.parse(result.stdout);
}

function summarize(samples) {
    return Object.fromEntries(
        Object.keys(samples[0]).map((key) => [
            key,
            percentile(
                samples.map((sample) => sample[key]),
                0.5,
            ),
        ]),
    );
}

function compare(before, after) {
    const names = Object.keys(platforms);
    const roots = { competitor: '', ...(before ? { before } : {}), after };
    const labels = Object.keys(roots);
    const samples = Object.fromEntries(
        names.map((name) => [name, Object.fromEntries(labels.map((label) => [label, []]))]),
    );
    for (const name of names) {
        for (const label of labels) {
            runSample(name, roots[label]);
        }
    }
    for (let round = 0; round < rounds; round++) {
        for (let i = 0; i < names.length; i++) {
            const name = names[(i + round) % names.length];
            for (let j = 0; j < labels.length; j++) {
                const label = labels[(j + i + round) % labels.length];
                samples[name][label].push(runSample(name, roots[label]));
            }
        }
    }
    const summary = Object.fromEntries(
        names.map((name) => [
            name,
            {
                packages: Object.fromEntries(
                    platforms[name].packages.map((pkg) => [
                        pkg,
                        JSON.parse(
                            readFileSync(
                                path.join(__dirname, 'node_modules', pkg, 'package.json'),
                                'utf8',
                            ),
                        ).version,
                    ]),
                ),
                ...Object.fromEntries(
                    labels.map((label) => [label, summarize(samples[name][label])]),
                ),
            },
        ]),
    );
    return {
        node: process.version,
        os: process.platform,
        rounds,
        commands,
        warmup,
        updates,
        summary,
        samples,
    };
}

function buildDirectory(input, label) {
    if (!input) {
        throw new Error(`${label}. Укажите папку проекта umbot.`);
    }
    const directory = path.resolve(input);
    for (const file of ['package.json', 'dist/index.js', 'dist/plugins.js']) {
        if (!statSync(path.join(directory, file), { throwIfNoEntry: false })?.isFile()) {
            throw new Error(
                `${label}: в «${directory}» нет ${file}. Укажите папку проекта umbot и выполните в ней npm run build.`,
            );
        }
    }
    return directory;
}

function main(args) {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
            before: { type: 'string' },
            after: { type: 'string' },
            help: { type: 'boolean', short: 'h' },
        },
    });
    if (values.help) {
        console.log(
            'node benchmark/comparison/cold-start.cjs — сравнить umbot из этого проекта с конкурентами.\n' +
                '  --before "../umbot-before"  Добавить замер из отдельной папки umbot до правок.\n' +
                '  --after "../umbot-after"    Измерить другую копию вместо текущего проекта.\n' +
                'В каждой указанной папке должны быть package.json и готовый dist/.',
        );
        return;
    }
    if (positionals.length > 2 || (positionals.length && (values.before || values.after))) {
        throw new Error(
            'Для указания папок используйте --before и --after. Справка доступна через --help.',
        );
    }
    const beforePath = values.before ?? positionals[0];
    const before =
        beforePath === undefined ? undefined : buildDirectory(beforePath, 'umbot до правок');
    const after = buildDirectory(values.after ?? positionals[1] ?? root, 'umbot после правок');
    console.log(JSON.stringify(compare(before, after), null, 2));
}

const args = process.argv.slice(2);
if (args[0] === '--worker') {
    measure(args[1], args[2])
        .then((sample) => console.log(JSON.stringify(sample)))
        .catch((error) => {
            console.error(error);
            process.exitCode = 1;
        });
} else {
    try {
        main(args);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
