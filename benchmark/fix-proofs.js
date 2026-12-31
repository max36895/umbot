// Измерения текущей сборки. Для сравнения версий запускать на обеих сборках.
const assert = require('node:assert/strict');
const { Bot, httpBuildQuery } = require('../dist');
const { AlisaAdapter } = require('../dist/plugins');
const { benchAsync, benchSync, aliceRequest } = require('./micro-runner');

async function main() {
    const bot = new Bot('alisa');
    bot.use(new AlisaAdapter());
    bot.setAppConfig({ isLocalStorage: true });
    bot.addCommand('x', ['xxx_yyy_zzz'], (_, ctx) => {
        ctx.text = 'ok';
    });
    try {
        const request = aliceRequest('xxx_yyy_zzz');
        await benchAsync(
            'Bot.run без звуков',
            () => bot.run('alisa', request),
            (res) => assert.equal(res.response.text, 'ok'),
        );
    } finally {
        await bot.close();
    }
    const formData = { q: '1', w: '2', e: '3', r: '4', t: '5', y: '6' };
    const expected = 'q=1&w=2&e=3&r=4&t=5&y=6';
    assert.equal(httpBuildQuery(formData), expected);
    benchSync('httpBuildQuery (6 ключей)', () => httpBuildQuery(formData).length, expected.length);
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
