import { ISound } from './interfaces';
import { TSoundProcessing } from '../../core';
import { BotController } from '../../controller';
import { isPromise } from '../../utils/isPromise';

/** Оставшиеся плейсхолдеры звуков: ключи с кириллицей/дефисом тоже вычищаются. */
const regReplace = /#[^#\s]+#/g;

/**
 * Удаляет оставшиеся плейсхолдеры звуков, заменяя группу плейсхолдеров
 * с пробелами вокруг одним пробелом. Намеренные двойные пробелы в остальном
 * тексте сохраняются.
 * @param text Текст ответа
 * @returns Текст без плейсхолдеров
 */
function stripSoundPlaceholders(text: string): string {
    const marked = text.replace(regReplace, '\u0000');
    let result = '';
    let i = 0;
    while (i < marked.length) {
        const ch = marked.charAt(i);
        if (ch !== '\u0000') {
            result += ch;
            i++;
            continue;
        }
        while (i < marked.length) {
            const current = marked.charAt(i);
            if (current !== '\u0000' && current !== ' ' && current !== '\t') {
                break;
            }
            i++;
        }
        const next = marked.charAt(i);
        if (result.length === 0 || next === '') {
            continue;
        }
        if (next === '\n' || next === '\r') {
            if (result.endsWith(' ') || result.endsWith('\t')) {
                result = result.slice(0, -1);
            }
            continue;
        }
        if (!result.endsWith(' ') && !result.endsWith('\t')) {
            result += ' ';
        }
    }
    return result.trim();
}

/**
 * @class Sound
 * Собирает звуковое сопровождение ответа: стандартные эффекты платформы и
 * свои файлы.
 *
 * - Работает на Алисе, Марусе, VK, Telegram и Viber
 * - Использует стандартные и пользовательские звуки
 * - Встраивает звуки в текстовые сообщения
 * - Настраивается под конкретную платформу
 *
 * Ограничения по платформам:
 *
 * Алиса:
 * - Аудиофайлы: MP3, до 1MB
 * - Длительность: до 30 секунд
 * - Стандартные звуки: <speaker audio="alice-xxx">
 * - Синтез речи: SSML-разметка
 *
 * Маруся:
 * - Аудиофайлы: MP3, до 1MB
 * - Длительность: до 30 секунд
 * - Стандартные звуки: <speaker audio="marusia-xxx">
 * - Синтез речи: SSML-разметка
 *
 * VK:
 * - Аудиофайлы: MP3, OGG, до 20MB
 * - Длительность: до 5 минут
 * - Голосовые сообщения: OGG (opus)
 *
 * Telegram:
 * - Аудиофайлы: MP3, M4A, до 50MB
 * - Длительность: без ограничений
 * - Голосовые сообщения: OGG (opus)
 *
 * Viber:
 * - Аудиофайлы: MP3, WAV, до 10MB
 * - Длительность: до 3 минут
 *
 * @example
 * ```ts
 * import { Sound } from 'umbot';
 *
 * // Создание экземпляра
 * const sound = new Sound();
 *
 * // Использование своих звуков
 * sound.sounds = [
 *     // Звук колокольчика
 *     {
 *         key: '#myKey#',
 *         sounds: ['<speaker audio="alice-xxx">']
 *     },
 * ];
 * // Получение текста со звуками (text, soundProcessing, controller)
 * const result = await sound.getSounds('Текст сообщения #myKey#', mySoundProcessing, controller);
 * ```
 *
 * @group Ответ пользователю
 */
export class Sound {
    /**
     * Массив звуков для воспроизведения.
     * Каждый элемент массива представляет собой объект с параметрами звука.
     */
    public sounds: ISound[];

    /**
     * Флаг использования стандартных звуков.
     * Если true, используются стандартные звуки платформы.
     * Актуально для Алисы и Маруси.
     *
     * @default true
     * @example
     * ```ts
     * // Использовать стандартные звуки
     * sound.isUsedStandardSound = true;
     *
     * // Использовать только пользовательские звуки
     * sound.isUsedStandardSound = false;
     * ```
     */
    public isUsedStandardSound: boolean;

    /**
     * Конструктор класса Sound.
     * Инициализирует пустой массив звуков и включает использование стандартных звуков.
     */
    public constructor() {
        this.sounds = [];
        this.isUsedStandardSound = true;
    }

    /**
     * Получает текст с встроенными звуками для конкретной платформы.
     *
     * Процесс работы:
     * 1. Если текст пуст — возвращает пустую строку
     * 2. Передаёт { text, usedStandardSound, sounds } и контроллер
     *    в обработчик `soundProcessing` (его предоставляет адаптер платформы)
     * 3. Если результат — строка, вырезает оставшиеся плейсхолдеры вида #key#
     *
     * @param {string | null} text - Исходный текст для обработки
     * @param {TSoundProcessing<TResult>} soundProcessing - Функция обработки звуков для платформы
     * @param {BotController} controller - Контроллер бота
     * @returns {Promise<TResult>} Текст со встроенными звуками для платформы;
     *   при falsy-результате soundProcessing (null/undefined/'') — исходный текст без изменений
     */
    public async getSounds<TResult = unknown>(
        text: string | null,
        soundProcessing: TSoundProcessing<TResult>,
        controller: BotController,
    ): Promise<TResult> {
        if (!text) {
            return '' as TResult;
        }
        const res = soundProcessing(
            {
                text,
                usedStandardSound: this.isUsedStandardSound,
                sounds: this.sounds,
            },
            controller,
        );
        // Асинхронный обработчик проверяем после await: Promise всегда truthy,
        // а разрешиться он может в null/undefined/'' — тогда нужен исходный текст.
        const stringRes = isPromise(res) ? await res : res;
        if (stringRes) {
            if (typeof stringRes === 'string') {
                if (!stringRes.includes('#')) {
                    return stringRes as TResult;
                }
                // Плейсхолдеры и пробелы вокруг них заменяются одним пробелом;
                // остальные (намеренные) двойные пробелы в тексте сохраняются.
                return stripSoundPlaceholders(stringRes) as TResult;
            }
            return stringRes;
        }
        return text as TResult;
    }
}
