import { IButtonOptions } from './interfaces/IButton';
import { Text } from '../../utils';
import { AppContext } from '../../core';

/**
 * Тип payload-данных кнопки (строка или объект)
 */
export type TBtnPayload = Record<string, unknown> | string | null;

/**
 * Интерфейс для кнопок
 */
export interface IButtonType<TButtonPayload = TBtnPayload> {
    /**
     * Тип кнопки.
     * Определяет поведение и внешний вид кнопки на разных платформах.
     */
    type: string | null;

    /**
     * Текст, отображаемый на кнопке.
     */
    title: string | null;

    /**
     * URL для перехода при нажатии на кнопку.
     * Обязателен для кнопок-ссылок (B_LINK); для саджестов может быть null.
     */
    url?: string | null;

    /**
     * Произвольные данные, отправляемые при нажатии на кнопку.
     * Используются для передачи дополнительной информации в обработчике.
     */
    payload: TButtonPayload | null;

    /**
     * Флаг, определяющий отображение кнопки как саджеста.
     * true - интерактивная кнопка
     * false - кнопка-ссылка (саджест)
     */
    hide: boolean;

    /**
     * Дополнительные параметры кнопки.
     * Могут включать специфичные для платформы настройки.
     */
    options: IButtonOptions;
}

/** Собирает стандартную UTM-разметку, кодируя пользовательские значения при необходимости. */
function getUtmSuffix(options: IButtonOptions): string {
    const source = options.utmSource || 'umbot';
    const medium = options.utmMedium || 'cpc';
    const campaign = options.utmCampaign || 'phone';
    if (source === 'umbot' && medium === 'cpc' && campaign === 'phone') {
        return 'utm_source=umbot&utm_medium=cpc&utm_campaign=phone';
    }
    return (
        'utm_source=' +
        encodeURIComponent(source) +
        '&utm_medium=' +
        encodeURIComponent(medium) +
        '&utm_campaign=' +
        encodeURIComponent(campaign)
    );
}

function init<TButtonPayload = TBtnPayload>(
    appContext: AppContext,
    title: string | null,
    url: string | null,
    payload: TButtonPayload | null,
    hide: boolean,
    options: IButtonOptions = {},
): IButtonType<TButtonPayload> | null {
    let res: IButtonType<TButtonPayload> | null = null;
    if (title?.trim()) {
        res = {
            title,
            type: null,
            payload,
            hide,
            options,
        };
        let correctUrl = url;
        if (correctUrl && Text.isUrl(correctUrl)) {
            const hashIndex = correctUrl.indexOf('#');
            const baseUrl = hashIndex !== -1 ? correctUrl.substring(0, hashIndex) : correctUrl;
            const fragment = hashIndex !== -1 ? correctUrl.substring(hashIndex) : '';

            if (appContext?.platformParams.utm_text === null) {
                if (!baseUrl.includes('utm_source')) {
                    const separator = baseUrl.includes('?') ? '&' : '?';
                    correctUrl = baseUrl + separator + getUtmSuffix(options) + fragment;
                }
            } else if (appContext?.platformParams.utm_text) {
                if (!baseUrl.includes('utm_source')) {
                    const separator = baseUrl.includes('?') ? '&' : '?';
                    correctUrl = `${baseUrl}${separator}${appContext?.platformParams.utm_text}${fragment}`;
                }
            }
        } else {
            correctUrl = null;
        }
        res.url = correctUrl;
    }
    return res;
}

/**
 * Возвращает кнопку в виде саджеста (ссылки под текстом).
 *
 * @param {AppContext} appContext Контекст приложения
 * @param {string | null} title Текст кнопки
 * @param {string | null} [url=''] URL для перехода (должен начинаться с http:// или https://)
 * @param {TBtnPayload | null} [payload=null] Дополнительные данные для обработки нажатия
 * @param {IButtonOptions} [options={}] Дополнительные параметры:
 * - utmSource: источник перехода
 * - utmMedium: тип рекламного канала
 * - utmCampaign: название рекламной кампании
 *
 * @example
 * ```ts
 * // Простая ссылка
 * const button1 = getLinkButton(appContext, 'Перейти на сайт', 'http://localhost');
 *
 * // Ссылка с UTM-метками
 * const button2 = getLinkButton(appContext, 'Купить', 'http://localhost/product', null, {
 *   utmSource: 'bot',
 *   utmMedium: 'button',
 *   utmCampaign: 'spring_sale'
 * });
 *
 * // Ссылка с дополнительными данными
 * const button3 = getLinkButton(appContext, 'Подробнее', 'http://localhost/article', {
 *   action: 'read',
 *   article_id: 123
 * });
 * ```
 *
 * @returns {IButtonType | null} При пустой подписи или `null` кнопка не создаётся и возвращается `null`. Невалидный URL не отклоняет кнопку — он превращается в `url: null`
 */
export function getLinkButton<TButtonPayload = TBtnPayload>(
    appContext: AppContext,
    title: string | null,
    url: string | null = '',
    payload: TButtonPayload | null = null,
    options: IButtonOptions = {},
): IButtonType<TButtonPayload> | null {
    return init(appContext, title, url, payload, false, options);
}

/**
 * Возвращает кнопку в виде интерактивной кнопки.
 *
 * @param {AppContext} appContext Контекст приложения
 * @param {string | null} title Текст кнопки
 * @param {string | null} [url=''] URL для перехода
 * @param {TBtnPayload | null} [payload=null] Дополнительные данные для обработки нажатия.
 *                                        Может быть строкой или объектом.
 * @param {IButtonOptions} [options={}] Дополнительные параметры:
 * - utmSource: источник перехода
 * - utmMedium: тип рекламного канала
 * - utmCampaign: название рекламной кампании
 *
 * @returns {IButtonType | null} При пустой подписи или `null` кнопка не создаётся и возвращается `null`. Невалидный URL не отклоняет кнопку — он превращается в `url: null`
 *
 * @example
 * ```ts
 * // Простая интерактивная кнопка
 * const button1 = getButton(appContext, 'Выбрать');
 *
 * // Кнопка с payload для обработки нажатия
 * const button2 = getButton(appContext, 'Купить', null, {
 *   action: 'buy',
 *   itemId: 123
 * });
 * ```
 */
export function getButton<TButtonPayload = TBtnPayload>(
    appContext: AppContext,
    title: string | null,
    url: string | null = '',
    payload: TButtonPayload | null = null,
    options: IButtonOptions = {},
): IButtonType<TButtonPayload> | null {
    return init(appContext, title, url, payload, true, options);
}
