import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(__dirname, '..');

function runNode(code: string, ...args: string[]): string {
    // Jest использует собственный загрузчик, поэтому проверяем dist в отдельном процессе Node.
    return execFileSync(process.execPath, ['-e', code, ...args], {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
    });
}

test.each(['umbot', 'umbot/plugins', 'umbot/extPlugins', 'umbot/utils'])(
    'require(%s) без чтения экспортов не загружает зависимости',
    (entry) => {
        const output = runNode(
            `
            const Module = require('node:module');
            const entry = process.argv[1];
            const loads = [];
            const load = Module._load;
            Module._load = function (request, parent, isMain) {
                loads.push(request);
                return load.call(this, request, parent, isMain);
            };
            require(entry);
            process.stdout.write(JSON.stringify(loads));
            `,
            entry,
        );

        expect(JSON.parse(output)).toEqual([entry]);
    },
);

test('выбор TelegramAdapter загружает только свой адаптер и зависимости, нужные для его работы', () => {
    const output = runNode(`
        const assert = require('node:assert/strict');
        const path = require('node:path');
        const plugins = require('umbot/plugins');
        const { TelegramAdapter } = plugins;
        assert.equal(new TelegramAdapter().platformName, 'telegram');
        assert.equal(plugins.TelegramAdapter, TelegramAdapter);

        const platforms = path.join(process.cwd(), 'dist', 'plugins', 'platforms');
        const loadedAdapters = Object.keys(require.cache)
            .filter((name) => name.startsWith(platforms + path.sep) && path.basename(name) === 'Adapter.js')
            .map((name) => path.basename(path.dirname(name)));
        for (const file of [
            'dist/controller/BaseBotController.js',
            'dist/core/Bot.js',
            'dist/plugins/db/File/Adapter.js',
            'dist/plugins/platforms/API/index.js',
            'dist/plugins/platforms/Telegram/apiFacade.js',
            'dist/plugins/platforms/Telegram/attachments.js',
            'dist/plugins/platforms/Base/polling.js',
        ]) {
            assert.equal(require.cache[path.join(process.cwd(), file)], undefined, file);
        }
        process.stdout.write(JSON.stringify(loadedAdapters));
    `);

    expect(JSON.parse(output)).toEqual(['Telegram']);
});

test.each([
    'AlisaAdapter',
    'MarusiaAdapter',
    'MaxAdapter',
    'SmartAppAdapter',
    'ViberAdapter',
    'VkAdapter',
])('чтение экспорта %s не загружает Bot', (name) => {
    runNode(
        `
        const assert = require('node:assert/strict');
        assert.equal(typeof require('umbot/plugins')[process.argv[1]], 'function');
        assert.equal(require.cache[require.resolve('./dist/core/Bot.js')], undefined);
        `,
        name,
    );
});

test.each([
    ['BaseDbAdapter', 'db/Base/Base', 'db/File/Adapter', 'db/Mongo/Adapter'],
    ['FileAdapter', 'db/File/Adapter', 'db/Mongo/Adapter'],
    ['MongoAdapter', 'db/Mongo/Adapter', 'db/File/Adapter'],
    [
        'TelegramRequest',
        'platforms/API/TelegramRequest',
        'platforms/API/MaxRequest',
        'platforms/API/VkRequest',
    ],
    [
        'MaxRequest',
        'platforms/API/MaxRequest',
        'platforms/API/TelegramRequest',
        'platforms/API/VkRequest',
    ],
])('чтение экспорта %s загружает его модуль без остальных реализаций', (name, entry, ...others) => {
    runNode(
        `
        const assert = require('node:assert/strict');
        const [name, entry, ...others] = process.argv.slice(1);
        const isLoaded = (file) =>
            Object.hasOwn(require.cache, require.resolve('./dist/plugins/' + file + '.js'));
        const plugin = require('umbot/plugins')[name];
        assert.equal(typeof plugin, 'function');
        assert.ok(isLoaded(entry), entry);
        for (const other of others) {
            assert.ok(!isLoaded(other), other);
        }
        `,
        name,
        entry,
        ...others,
    );
});

test('именованные ESM-импорты возвращают те же значения, что CommonJS', () => {
    runNode(`
        const assert = require('node:assert/strict');
        Promise.all([import('umbot'), import('umbot/plugins'), import('umbot/extPlugins')])
            .then(([core, plugins, ext]) => {
                for (const [entry, esm] of [['umbot', core], ['umbot/plugins', plugins], ['umbot/extPlugins', ext]]) {
                    const cjs = require(entry);
                    for (const key of Object.keys(cjs)) {
                        assert.ok(Object.hasOwn(esm, key), entry + ': ' + key);
                        assert.equal(esm[key], cjs[key], entry + ': ' + key);
                    }
                }
                assert.equal(plugins.fullPlatforms.length, 1);
                assert.equal(Object.keys(new core.Bot().use(plugins.fullPlatforms).getAppContext().platforms).length, 7);
            }).catch((error) => {
                console.error(error);
                process.exitCode = 1;
            });
    `);
});
