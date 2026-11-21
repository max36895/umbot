'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { asRegExp, SCENARIOS, buildRequests, slotFor } = require('./runner');

const ROOT = path.resolve(__dirname, '../..');
const TRIALS = 20;
const REQUESTS = 200;
const ENTRIES = { plain: './dist/index.js', cloud: './dist/cloud/index.js' };

function makeVkIoHandler(nodes, apiResponse) {
    const { VK } = require('vk-io');
    const { HearManager } = require('@vk-io/hear');
    const vk = new VK({ token: 'offline-benchmark' });
    // SDK формирует запрос через свой публичный API. На этом уровне подменяем
    // отправку, чтобы измерение не включало сеть и лимиты очереди VK API.
    vk.api.callWithRequest = async ({ method, params }) => apiResponse(method, params.message);
    const hear = new HearManager();
    for (const {
        slots: [slot],
        isPattern,
        response,
    } of nodes) {
        const match = isPattern ? new RegExp(slot, 'ium') : asRegExp(slot);
        hear.hear(match, (ctx) => ctx.send(response.text));
    }
    hear.onFallback((ctx) => ctx.send('fallback'));
    const route = hear.middleware;
    // В этом стенде все события от одного пользователя. Как у VkAdapter,
    // первый запрос получает его профиль, остальные используют кэш.
    const profiles = new Map();
    vk.updates.on('message_new', async (ctx, next) => {
        if (!profiles.has(ctx.senderId)) {
            profiles.set(ctx.senderId, await vk.api.users.get({ user_ids: [ctx.senderId] }));
        }
        await route(ctx, next);
    });
    return async ({ body }) => {
        await vk.updates.handleWebhookUpdate(JSON.parse(body));
        return { statusCode: 200, body: 'ok' };
    };
}

async function measure(mode) {
    const { events, expected, nodes } = JSON.parse(fs.readFileSync(0, 'utf8'));
    let sent;
    let sentCount = 0;
    let profileReads = 0;
    function apiResponse(method, message) {
        switch (method) {
            case 'users.get':
                profileReads++;
                return [{ id: 1000, first_name: 'Test' }];
            case 'messages.send':
                sent = message;
                sentCount++;
                return 1;
            default:
                throw new Error('Неожиданный вызов VK API');
        }
    }
    globalThis.fetch = async (url, options) => {
        const method = new URL(url).pathname.split('/').at(-1);
        const message =
            method === 'messages.send' ? new URLSearchParams(options.body).get('message') : null;
        const response = apiResponse(method, message);
        return { ok: true, json: async () => ({ response }) };
    };

    const start = performance.now();
    const handler =
        mode === 'vk-io'
            ? makeVkIoHandler(nodes, apiResponse)
            : require(path.resolve(ENTRIES[mode])).handler;
    const ready = performance.now();
    let firstMs = 0;
    let sumMs = 0;
    for (const [index, event] of events.entries()) {
        const before = performance.now();
        const response = await handler(event);
        const after = performance.now();
        if (index === 0) {
            firstMs = after - before;
        }
        sumMs += after - before;
        assert.equal(response.statusCode, 200);
        assert.equal(response.body, 'ok');
        assert.equal(sent, expected);
        assert.equal(sentCount, index + 1);
    }
    assert.equal(profileReads, 1);
    const umbot = require.resolve('umbot', { paths: [process.cwd()] });
    assert.equal(Object.hasOwn(require.cache, umbot), mode === 'plain');
    return {
        loadMs: ready - start,
        firstMs,
        totalMs: ready - start + firstMs,
        meanMs: sumMs / events.length,
    };
}

function makeProject(generateFromFlow, directory, scenario, slotFor) {
    const expected =
        scenario.hit === 'fallback' ? 'fallback' : 'reply_' + Math.floor(scenario.cmds / 2);
    const nodes = Array.from({ length: scenario.cmds }, (_, i) => {
        const slot = slotFor(scenario, i);
        return {
            type: 'command',
            id: 'cmd_' + i,
            name: 'cmd_' + i,
            slots: [slot instanceof RegExp ? slot.source : slot],
            isPattern: slot instanceof RegExp,
            response: { text: 'reply_' + i },
        };
    });
    const flowPath = directory + '.json';
    fs.writeFileSync(
        flowPath,
        JSON.stringify({
            name: 'vk-cloud-benchmark',
            platforms: ['vk'],
            tokens: { vk: 'offline-benchmark' },
            database: { type: 'none' },
            fallback: { text: 'fallback' },
            nodes,
            edges: [],
        }),
    );

    const log = console.log;
    console.log = () => {};
    try {
        generateFromFlow(flowPath, directory, { useCloud: true });
    } finally {
        console.log = log;
    }
    const options = { cwd: directory, encoding: 'utf8', timeout: 30_000 };
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules/typescript/bin/tsc')], options);
    execFileSync(process.execPath, ['./scripts/bundle-cloud.js'], options);
    return { nodes, expected };
}

function trials(directory, events, project) {
    const input = JSON.stringify({ events, ...project });
    const samples = { plain: [], cloud: [], 'vk-io': [] };
    const modes = Object.keys(samples);
    for (let i = 0; i < TRIALS; i++) {
        const first = i % modes.length;
        const order = modes.slice(first).concat(modes.slice(0, first));
        for (const mode of order) {
            const result = execFileSync(process.execPath, [__filename, '--worker', mode], {
                cwd: directory,
                env: {
                    ...process.env,
                    NODE_DISABLE_COMPILE_CACHE: '1',
                    VK_TOKEN: 'offline-benchmark',
                    VK_SECRET_KEY: '',
                },
                encoding: 'utf8',
                input,
                timeout: 30_000,
            });
            samples[mode].push(JSON.parse(result));
        }
    }
    return samples;
}

function median(samples, field) {
    const values = samples.map((sample) => sample[field]).sort((a, b) => a - b);
    return (
        (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
    );
}

function main() {
    const { generateFromFlow } = require('../../cli/flowGenerator');
    const { vkUpdate } = require('./vk');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'umbot-vk-cloud-'));
    try {
        const modules = path.join(temp, 'node_modules');
        // Все сценарии используют снимок dist. Пересборка рабочего дерева
        // во время долгого прогона не меняет реализацию между измерениями.
        const umbotPackage = path.join(modules, 'umbot');
        fs.mkdirSync(umbotPackage, { recursive: true });
        fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(umbotPackage, 'package.json'));
        fs.cpSync(path.join(ROOT, 'dist'), path.join(umbotPackage, 'dist'), { recursive: true });
        for (const name of ['esbuild', '@types']) {
            fs.symlinkSync(
                path.join(ROOT, 'node_modules', name),
                path.join(modules, name),
                'junction',
            );
        }

        console.log('VK Cloud Functions: umbot (tsc), umbot (tsc + esbuild), vk-io + @vk-io/hear');
        console.log(
            'Node %s, %d новых процессов на вариант, %d апдейтов без прогрева.',
            process.version,
            TRIALS,
            REQUESTS,
        );
        console.log(
            'Одинаковые события и ответы. Профиль и отправка VK подменены локально. Время в мс.',
        );
        console.log(
            'Загрузка включает регистрацию. Сумма включает первый ответ. Время запуска Node не входит.',
        );
        console.log('Сценарий | Вариант | Загрузка | Первый ответ | Сумма | Среднее первых 200');
        for (const [index, scenario] of SCENARIOS.entries()) {
            const directory = path.join(temp, 'scenario-' + index);
            const project = makeProject(generateFromFlow, directory, scenario, slotFor);
            const events = buildRequests(scenario)
                .slice(0, REQUESTS)
                .map((text, id) => ({
                    body: JSON.stringify(vkUpdate(text, 1000 + id, 1000)),
                    headers: {},
                }));
            const samples = trials(directory, events, project);
            for (const [mode, values] of Object.entries(samples)) {
                const timings = ['loadMs', 'firstMs', 'totalMs', 'meanMs'].map((field) =>
                    median(values, field).toFixed(3),
                );
                console.log([scenario.name, mode, ...timings].join(' | '));
            }
        }
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

if (process.argv[2] === '--worker') {
    measure(process.argv[3]).then(
        (result) => console.log(JSON.stringify(result)),
        (error) => {
            console.error(error);
            process.exitCode = 1;
        },
    );
} else {
    main();
}
