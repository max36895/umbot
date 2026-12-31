import { Buttons, TButton } from '../button';
import { Text, isFileSync } from '../../utils';
import { AppContext } from '../../core';

/**
 * @interface IImageParams
 * Интерфейс параметров изображения для настройки отображения в различных платформах.
 *
 * Особенности:
 * - Содержит только индексную сигнатуру; фактически читаются ключи SmartApp:
 *   titleTypeface, titleText_color, titleMax_lines, descTypeface, descText_color, descMax_lines
 * - Остальные ключи (titleMargins, descMargins и произвольные) адаптеры игнорируют
 *
 * @example
 * ```ts
 * // Базовые параметры
 * const params: IImageParams = {
 *     titleTypeface: 'headline2',
 *     titleText_color: 'default',
 *     descTypeface: 'body3',
 *     descText_color: 'secondary'
 * };
 *
 * // Расширенные параметры
 * const extendedParams: IImageParams = {
 *     titleTypeface: 'headline2',
 *     titleText_color: 'default',
 *     titleMargins: { top: '4x', left: '8x', right: '8x' },
 *     titleMax_lines: 2,
 *     descTypeface: 'body3',
 *     descText_color: 'secondary',
 *     descMargins: { top: '2x', left: '8x', right: '8x' },
 *     descMax_lines: 3,
 *     customParam: 'value'
 * };
 * ```
 */
export interface IImageParams {
    /**
     * Дополнительные параметры изображения.
     * Позволяет расширять интерфейс специфичными параметрами.
     *
     * @example
     * ```ts
     * // Добавление пользовательских параметров
     * const params: IImageParams = {
     *     titleTypeface: 'headline2',
     *     customWidth: '100%',
     *     customHeight: '200px',
     *     customStyle: { borderRadius: '8px' }
     * };
     * ```
     */
    [name: string]: unknown;
}

/**
 * Инициализация кнопки.
 * @param {TButton} button - Кнопка (строка или объект)
 * @param {Buttons} buttonInst - Экземпляр компонента кнопок
 */
export function initButton(button: TButton, buttonInst: Buttons): void {
    if (typeof button === 'string') {
        buttonInst.addBtn(button);
    } else {
        buttonInst.addBtn(
            button.title || button.text || null,
            button.url || null,
            (button.payload || null) as Record<string, unknown>,
            button.options || {},
        );
    }
}

/**
 * Изображение и его метаданные: источник, заголовок, описание, кнопки и
 * параметры отображения.
 *
 * - Источник: URL, файл или токен платформы
 * - Текст: заголовок и описание
 * - Кнопки и действия
 * - Параметры показа (SmartApp): шрифт, цвет, число строк
 *
 * @example
 * ```ts
 * import { getImage, type AppContext } from 'umbot';
 *
 * declare const appContext: AppContext;
 * const image = getImage(appContext, 'cover.jpg', 'Товар', 'Описание', {
 *     title: 'Купить',
 *     url: 'https://shop.example/item',
 * });
 * if (!image) throw new Error('getImage вернул null');
 *
 * image.desc = 'Описание товара';
 * image.params.titleTypeface = 'headline2';
 * ```
 */
export interface IImageType<TImageParams extends IImageParams = IImageParams> {
    /**
     * Кнопки для обработки действий с изображением.
     * Зависит от типа приложения и платформы.
     *
     * @see Buttons
     */
    button?: Buttons;

    /**
     * Заголовок изображения. Отображается над изображением.
     */
    title: string;

    /**
     * Описание изображения. Отображается под изображением.
     */
    desc: string;

    /**
     * Идентификатор изображения.
     * Используется для платформ, поддерживающих токены.
     * Обычно проставляется автоматически в getImage() из аргумента image
     * (или null, если передан URL/файл); перезапись вручную — редкий случай
     * (например, замена токена на актуальный).
     */
    imageToken: string | null;

    /**
     * Путь к изображению: URL или путь к локальному файлу.
     */
    imageDir: string | null;

    /**
     * Дополнительные параметры изображения.
     * Настройки отображения для разных платформ; читаемые ключи — в {@link IImageParams}.
     */
    params: TImageParams;
}

/**
 * Инициализация изображения.
 * Устанавливает основные параметры изображения и проверяет их корректность.
 *
 * Процесс работы:
 * 1. Проверяет тип изображения (токен или путь):
 *    - Если isToken=true, использует image как токен
 *    - Иначе проверяет валидность URL или файла
 * 2. Устанавливает заголовок и описание без подстановки пользовательского содержимого.
 * 3. Добавляет кнопки, если они есть:
 *    - Поддерживает строковые кнопки
 *    - Поддерживает объекты кнопок
 *
 * @param {AppContext} appContext - Контекст приложения
 * @param {string | null} image - Путь к изображению или токен
 * @param {string} title - Заголовок изображения
 * @param {string} [desc=''] - Описание изображения
 * @param {TButton | null} [button=null] - Кнопки для изображения
 * @param {boolean} [isToken=false] - Флаг, говорящий о том, что явно передается токен
 * @returns {IImageType | null} Описание изображения или null, если image и title пусты
 *   либо распознан недоступный путь или некорректный URL. Для явного токена используйте isToken.
 *
 * @example
 * ```ts
 * import { getImage, type AppContext } from 'umbot';
 *
 * declare const appContext: AppContext;
 * const image = getImage(appContext, 'http://localhost/image.jpg', 'Заголовок', 'Описание', {
 *     title: 'Кнопка',
 *     url: 'http://localhost',
 * });
 * if (image) {
 *     image.params.titleTypeface = 'headline2';
 * }
 * ```
 */
export function getImage(
    appContext: AppContext,
    image: string | null,
    title: string,
    desc: string = '',
    button: TButton | null = null,
    isToken: boolean = false,
): IImageType | null {
    const res: IImageType = {
        imageToken: image,
        imageDir: null,
        title: '',
        desc: '',
        params: {},
    };
    if (!isToken && image && (Text.isUrl(image) || isFileSync(image))) {
        res.imageDir = image;
        res.imageToken = null;
    } else if (
        !isToken &&
        image &&
        /^(?:[./\\]|[a-z]:[\\/]|[a-z]+:\/\/)|\.(?:png|jpe?g|gif|webp|bmp|svg|avif)$/iu.test(image)
    ) {
        appContext?.logWarn('Изображение пропущено: файл не найден или URL некорректен.');
        return null;
    }
    if (image || title) {
        res.title = title || '';
        res.desc = desc || '';
        if (button) {
            res.button = new Buttons(appContext);
            initButton(button, res.button);
        }
        return res;
    }
    return null;
}
