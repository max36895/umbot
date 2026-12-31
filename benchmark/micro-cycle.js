// Сравнение двух вариантов ручной обработки запроса без очереди и хранилища Bot.run().
const assert = require('node:assert/strict');
const { Bot, BaseBotController } = require('../dist');
const { AlisaAdapter } = require('../dist/plugins');
const { benchAsync, benchSync, aliceRequest } = require('./micro-runner');

async function main() {
    const bot = new Bot('alisa');
    const adapter = new AlisaAdapter();
    bot.use(adapter);
    bot.setAppConfig({ isLocalStorage: true });
    bot.addCommand('x', ['xxx_yyy_zzz'], (_, ctx) => {
        ctx.text = 'ok';
    });
    const context = bot.getAppContext();
    const ctrl = new BaseBotController(context);
    const request = aliceRequest('xxx_yyy_zzz');
    const raw = JSON.stringify(request);
    async function run(controller) {
        controller.appType = 'alisa';
        adapter.setQueryData(request, controller);
        await controller.run();
        return adapter.getContent(controller, null);
    }
    const check = (result) => assert.equal(result.response.text, 'ok');
    try {
        await benchAsync('Новый контроллер', () => run(new BaseBotController(context)), check);
        await benchAsync(
            'Повторное использование контроллера',
            () => {
                ctrl.clearStoreData();
                return run(ctrl);
            },
            check,
        );
        benchSync('JSON.parse + чтение', () => JSON.parse(raw).request.command.length, 11);
        benchSync('Чтение разобранного объекта', () => request.request.command.length, 11);
        const shared = new Map();
        const useMap = (map, i) => {
            map.set('x', i);
            return Number(map.get('x') === i);
        };
        benchSync('Новая Map + set/get', (i) => useMap(new Map(), i), 1);
        benchSync('Общая Map + set/get', (i) => useMap(shared, i), 1);
    } finally {
        await bot.close();
    }
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
