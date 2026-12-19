/**
 * Обработка звуков SmartApp: маркеры звуков вычищаются, текст уходит с типом application/ssml.
 */
import { ISoundInfo } from '../../../core/interfaces/IBot';
import { stripSoundMarkup } from '../Base/utils';

/**
 * Удаляет маркеры звуков из TTS SmartApp: платформа не поддерживает их встраивание.
 * Чистятся стандартные ключи, ключи пользовательских звуков и SSML-разметка.
 * @param soundInfo Текст и зарегистрированные звуки
 * @returns Произносимый текст без неподдерживаемых маркеров
 */
export function soundProcessing(soundInfo: ISoundInfo): string {
    return stripSoundMarkup(
        soundInfo.text,
        soundInfo.sounds.map((sound) => sound.key),
    );
}
