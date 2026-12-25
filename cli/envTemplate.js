'use strict';

/**
 * Шаблон .env проекта. Значения пустые: фреймворк пропускает пустые переменные,
 * а заглушка вида `your-token` стала бы настоящим значением — `VK_SECRET_KEY`
 * с ней отклонял бы все запросы VK.
 */
const ENV_TEMPLATE = `# Файл читает приложение (env: './.env' в конфигурации), в git он не попадает.
# Заполните переменные платформ, которые используете; пустые значения игнорируются.
# The app reads this file (env: './.env' in the config); it is not committed to git.
# Fill in the platform variables you use; empty values are ignored.

# Telegram
TELEGRAM_TOKEN=
# Секрет вебхука: создаётся командой \`npx umbot webhook telegram <https-url>\`
# Webhook secret: created by \`npx umbot webhook telegram <https-url>\`
TELEGRAM_WEBHOOK_SECRET=

# VK
VK_TOKEN=
VK_CONFIRMATION_TOKEN=
VK_SECRET_KEY=

# MAX
MAX_TOKEN=
# Секрет вебхука: создаётся командой \`npx umbot webhook max <https-url>\`
# Webhook secret: created by \`npx umbot webhook max <https-url>\`
MAX_WEBHOOK_SECRET=

# Viber
VIBER_TOKEN=

# Алиса и Сбер Салют / Yandex Alice and Sber Salute
ALISA_TOKEN=
SMARTAPP_TOKEN=

# Маруся (только существующие навыки) / Marusia (existing skills only)
MARUSIA_TOKEN=

# Yandex SpeechKit для озвучки в Telegram, VK и MAX / for TTS in Telegram, VK and MAX
SPEECH_KIT_TOKEN=

# MongoDB (нужны только с MongoAdapter или другой базой данных)
# MongoDB (only needed with MongoAdapter or another database)
DB_HOST=
DB_USER=
DB_PASSWORD=
DB_NAME=
`;

/**
 * Имена, которые фреймворк читает из окружения, включая устаревшие/не попадающие
 * в шаблон: без них облачная функция потеряла бы рабочую конфигурацию.
 */
const KNOWN_ENV_NAMES = Object.freeze([
    ...Array.from(ENV_TEMPLATE.matchAll(/^([A-Z0-9_]+)=/gm), (match) => match[1]),
    // Устаревшее имя токена Алисы — поддерживается AppContext.
    'YANDEX_TOKEN',
]);

/**
 * Env-переменная токена каждой платформы. Единый источник для генератора
 * `from-flow` и `create`: имя переменной не должно расходиться между командами.
 */
const PLATFORM_TOKEN_ENV_NAMES = Object.freeze({
    telegram: 'TELEGRAM_TOKEN',
    vk: 'VK_TOKEN',
    alisa: 'ALISA_TOKEN',
    marusia: 'MARUSIA_TOKEN',
    smart_app: 'SMARTAPP_TOKEN',
    max_app: 'MAX_TOKEN',
    viber: 'VIBER_TOKEN',
});

module.exports = { ENV_TEMPLATE, KNOWN_ENV_NAMES, PLATFORM_TOKEN_ENV_NAMES };
