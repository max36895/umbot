/**
 * Модуль для работы с конфигурацией окружения
 *
 * Предоставляет функционал для:
 * - Загрузки переменных окружения из файла .env
 * - Типизации конфигурационных параметров
 * - Управления токенами для различных платформ
 * - Настройки подключения к базе данных
 */
import { freadSync } from './standard/util';
import * as path from 'path';

/**
 * Конфигурация окружения: известные фреймворку переменные и собственные ключи проекта.
 *
 * Известные поля читаются из `.env` при загрузке; остальные значения доступны
 * через индекс: `loadEnvFile('.env').data?.['WEATHER_KEY']`.
 *
 * @example
 * ```dotenv
 * # Платформы
 * TELEGRAM_TOKEN=123456:ABC-DEF...
 * VK_TOKEN=vk1.a...
 * VK_CONFIRMATION_TOKEN=abcdef123456
 * VK_SECRET_KEY=abc123def456
 * MAX_TOKEN=...
 *
 * # База данных
 * DB_HOST=localhost
 * DB_USER=root
 * DB_PASSWORD=secret
 * DB_NAME=myapp
 * ```
 */
export interface IEnvConfig {
    /** Собственные переменные проекта из того же файла: `loadEnvFile('.env').data?.['API_TOKEN']`. */
    [name: string]: string | undefined;

    /** Токен Telegram Bot API, выданный BotFather. */
    TELEGRAM_TOKEN?: string;

    /** Токен сообщества VK, у которого включены сообщения. */
    VK_TOKEN?: string;

    /** Строка подтверждения Callback API VK: без неё вебхук VK не зарегистрировать. */
    VK_CONFIRMATION_TOKEN?: string;

    /**
     * Секрет Callback API VK (опция в настройках сообщества). Если задан, адаптер
     * сверяет поле `secret` каждого запроса и отклоняет чужие вызовы.
     */
    VK_SECRET_KEY?: string;

    /** Токен Viber REST Bot API из панели администратора сообщества. */
    VIBER_TOKEN?: string;

    /**
     * Устаревшее имя токена Яндекс.Диалогов.
     * @deprecated Используйте `ALISA_TOKEN`: при задании обоих приоритет у `ALISA_TOKEN`.
     */
    YANDEX_TOKEN?: string;

    /** Токен навыка Алисы; при задании обоих с `YANDEX_TOKEN` приоритет у этого поля. */
    ALISA_TOKEN?: string;

    /** Токен навыка Маруси. */
    MARUSIA_TOKEN?: string;

    /** Токен бота MAX. */
    MAX_TOKEN?: string;

    /**
     * `secret_token` вебхука Telegram. Записывается в `tokens.telegram.webhookSecret`
     * и включает проверку заголовка `X-Telegram-Bot-Api-Secret-Token`;
     * `npx umbot webhook telegram <url>` создаёт его сам.
     */
    TELEGRAM_WEBHOOK_SECRET?: string;

    /**
     * `secret` подписки MAX. Записывается в `tokens.max_app.webhookSecret`
     * и включает проверку заголовка `X-Max-Bot-Api-Secret`;
     * `npx umbot webhook max <url>` создаёт его сам.
     */
    MAX_WEBHOOK_SECRET?: string;

    /** Токен SmartApp из `.env`; адаптеру не нужен, но CLI записывает его в конфиг. */
    SMARTAPP_TOKEN?: string;

    /**
     * Ключ Yandex SpeechKit для TTS в Telegram, VK и MAX. Копируется в
     * `speech_kit_token` этих платформ; принимается API-ключ (заголовок `Api-Key`)
     * или IAM-токен `t1.…` (заголовок `Bearer`, живёт не больше 12 часов).
     */
    SPEECH_KIT_TOKEN?: string;

    /** Адрес сервера БД: `localhost`, IP-адрес или доменное имя. */
    DB_HOST?: string;

    /** Имя пользователя БД. */
    DB_USER?: string;

    /** Пароль БД: храните в `.env`, а не в репозитории. */
    DB_PASSWORD?: string;

    /** Имя базы данных. */
    DB_NAME?: string;
}

/**
 * Статус загрузки конфигурации
 */
export interface IEnvConfigStatus {
    /**
     * Флаг успешности загрузки
     */
    status: boolean;
    /**
     * Ошибка загрузки
     */
    error?: string;
    /**
     * Данные конфигурации
     */
    data?: IEnvConfig;
}

/**
 * Загружает переменные окружения из файла .env
 *
 * @param {string} envPath - Путь к файлу .env
 * @returns {IEnvConfigStatus} Результат загрузки со статусом и данными
 *
 * @remarks
 * Функция:
 * - Читает файл .env
 * - Парсит строки формата KEY=VALUE
 * - Игнорирует пустые строки и комментарии
 * - Удаляет кавычки из значений
 *
 * @example
 * ```ts
 * import { loadEnvFile } from 'umbot/utils';
 *
 * // Загрузка конфигурации
 * const result = loadEnvFile('.env');
 *
 * // Использование значений, в том числе собственных переменных проекта
 * if (result.status) {
 *   const telegramToken = result.data?.TELEGRAM_TOKEN;
 *   const weatherKey = result.data?.['WEATHER_KEY'];
 * } else {
 *   console.error(result.error);
 * }
 * ```
 */
export function loadEnvFile(envPath: string): IEnvConfigStatus {
    const fileData = freadSync(path.resolve(envPath));
    if (fileData.success) {
        const envContent = fileData.data as string;
        const envVars: IEnvConfig = {};

        envContent.split('\n').forEach((line) => {
            // `export NAME=value` — штатный формат .env (shell/CLI): префикс
            // снимается, и токен читается ботом так же, как командой webhook/doctor.
            const trimmedLine = line.trim().replace(/^export\s+/, '');
            if (trimmedLine && !trimmedLine.startsWith('#')) {
                const [key, ...valueParts] = trimmedLine.split('=');
                let value = valueParts.join('=').trim();
                // Убираем inline comments, но только если `#` начинается с пробела
                // (конвенция dotenv): в `DB_PASSWORD=pass#word` решётка — часть
                // значения, а не комментарий.
                const commentMatch = value.match(/(?:^|\s)#/);
                if (commentMatch && commentMatch.index !== undefined) {
                    // Проверяем, что # не внутри кавычек
                    const beforeComment = value.substring(0, commentMatch.index);
                    const singleQuotes = (beforeComment.match(/'/g) || []).length;
                    const doubleQuotes = (beforeComment.match(/"/g) || []).length;
                    if (singleQuotes % 2 === 0 && doubleQuotes % 2 === 0) {
                        value = beforeComment.trim();
                    }
                }
                if (key && value) {
                    envVars[key.trim() as keyof IEnvConfig] = value.replace(/^["']|["']$/g, '');
                }
            }
        });

        return { status: true, data: envVars };
    } else {
        return {
            status: false,
            error: `Error loading .env file: ${fileData.error || 'Unknown error'}`,
        };
    }
}
