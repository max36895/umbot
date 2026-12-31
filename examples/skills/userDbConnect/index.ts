import skillDefaultConfig from '../../config/skillDefaultConfig';
import skillDefaultParam from '../../config/skillDefaultParam';
import { StandardController } from './controller/StandardController';
import { BotTest } from 'umbot/test';
import DBAdapter from './dbConnect/DBAdapter';
import { AlisaAdapter } from 'umbot/plugins';

const bot = new BotTest();
bot.use(new AlisaAdapter());
bot.use(new DBAdapter());
bot.setAppConfig(skillDefaultConfig());
bot.setPlatformParams(skillDefaultParam());
bot.initBotController(StandardController);

// Читаем данные, которые адаптер БД сохранил в прошлом запросе: этим
// проверяется, что реализованы и запись, и чтение.
bot.addCommand('saved', ['что сохранено'], (_, ctx) => {
    const saved = ctx.userData.saved;
    ctx.text = saved
        ? `В базе: ${String(saved)}`
        : 'В базе пока ничего нет — сначала выполните "сохрани ...".';
});
bot.test().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
