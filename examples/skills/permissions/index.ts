import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import { commandPermissionGuard, permissionMap } from 'umbot/middleware';
import skillStorageConfig from '../../config/skillStorageConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем обработку для всех доступных платформ
bot.setAppConfig(skillStorageConfig()); // isLocalStorage: true — роль переживёт запросы

/**
 * Роли пользователей демо. ⚠️ В реальном приложении роли берут из доверенного
 * источника (своя БД, корпоративный каталог) — всё, что приходит в payload
 * запроса, подделывается: платформа не подписывает user_id и тексты.
 */
const ROLE_PERMISSIONS: Record<string, string[]> = {
    user: ['stats:read'],
    admin: ['stats:read', 'admin'],
};

// Политика применяется к выбранной команде, включая ввод с аргументами.
// Отказ — обработчик не выполняется, пользователь получает deniedText.
bot.beforeCommand(
    commandPermissionGuard({
        // Разрешения пользователя в текущей области. Область кодируется в строке
        // разрешения ('ws-a:admin'), поэтому права разных workspace не смешиваются.
        getPermissions: (ctx) => ROLE_PERMISSIONS[String(ctx.userData.role ?? 'user')] ?? [],
        required: permissionMap({
            статистика: 'stats:read',
            админка: 'admin', // только для администраторов
        }),
        deniedText: 'Эта команда доступна не всем.',
    }),
);

bot.addCommand('роль', ['роль'], (userCommand, ctx) => {
    const role = userCommand.includes('админ') ? 'admin' : 'user';
    ctx.userData.role = role; // мерж по ключу, не переприсваивание userData
    ctx.text = `Роль теперь: ${role}. Команды: "статистика" (stats:read), "админка" (admin).`;
});

bot.addCommand('статистика', ['статистика'], (_, ctx) => {
    ctx.text = `Запросов обработано: ${Number(ctx.userData.requests ?? 0) + 1}`;
});

bot.addCommand('админка', ['админка'], (_, ctx) => {
    ctx.text = 'Секретная панель администратора.';
});

// Добавляем команду для выхода
bot.addCommand('exit', ['пока'], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Пока, пока!';
});

/**
 * Отображаем ответ навыка в консоли.
 */
const params: IBotTestParams = {
    isShowResult: true,
    isShowStorage: true,
    isShowTime: true,
};
bot.test(params);
