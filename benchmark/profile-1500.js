// Профиль поиска по всем 1500 командам, включая конец плана.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { Bot } = require('../dist');
const { AlisaAdapter } = require('../dist/plugins');
const { aliceRequest, benchAsync } = require('./micro-runner');

async function main() {
    const bot = new Bot('alisa');
    bot.use(new AlisaAdapter());
    bot.setAppConfig({ isLocalStorage: true });
    const requests = Array.from({ length: 1500 }, (_, i) => {
        const prefix = i * 100 + '_cmd_' + i + '_';
        bot.addCommand('cmd_' + i, [new RegExp('^' + prefix + '\\d+$')], (_, ctrl) => {
            ctrl.text = 'handled_' + i;
        });
        return aliceRequest(prefix + '123');
    });
    try {
        await delay(100);
        const run = (i) => bot.run('alisa', requests[i % requests.length]);
        for (let i = 0; i < requests.length; i++)
            assert.equal((await run(i)).response.text, 'handled_' + i);
        await benchAsync(
            '1500 RegExp, полный диапазон',
            run,
            (r) => assert.equal(r.response.text, 'handled_1499'),
            requests.length * 10,
        );
    } finally {
        await bot.close();
    }
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
