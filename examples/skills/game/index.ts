// Пример работает как HTTP-сервер (вебхуки платформ). Для консольного
// режима замените Bot на BotTest из 'umbot/test' и вызовите bot.test().
import { Bot } from 'umbot';
import { fullPlatforms, FileAdapter } from 'umbot/plugins'; // Подключаем все необходимые адаптеры
import skillGameConfig from './config/skillGameConfig';
import skillGameParam from './config/skillGameParam';
import { GameController } from './controller/GameController'; // Подключаем контроллер с логикой приложения

const bot = new Bot(); // Создаем класс с приложением
bot.use(fullPlatforms); // Подключаем все доступные платформы
bot.use(new FileAdapter()); // Подключаем файловую базу данных
bot.setAppConfig(skillGameConfig());
bot.setPlatformParams(skillGameParam());
bot.initBotController(GameController); // Подключаем контроллер для работы приложения
// Для консольного режима: new BotTest() из 'umbot/test' и
// bot.test({ isShowResult: true, isShowStorage: false, isShowTime: true }).
bot.start('localhost', 3000); // Запускаем приложение
