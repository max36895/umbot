import { Text, IButtonType } from 'umbot';

/**
 * Свой формат для кнопок
 */
export interface IButton {
    /**
     * Текст кнопки. Максимум 64 символа
     */
    text: string;
    /**
     * Ссылка, по которой будет осуществлен переход при нажатии
     */
    url?: string;
    /**
     * Тип кнопки
     */
    type: 'button' | 'link';
}
/**
 * Получение кнопок в нужном формате
 * @param buttons Информация о кнопках
 */
export function buttonProcessing(buttons: IButtonType[]): IButton[] | null {
    const objects: IButton[] = [];

    buttons.forEach((button) => {
        if (button.title) {
            const object: IButton = {
                text: Text.resize(button.title, 64),
                // Ссылку определяет url, а не hide: hide лишь скрывает кнопку
                // после нажатия и у обычных кнопок тоже бывает true.
                type: button.url ? 'link' : 'button',
            };
            if (button.url) {
                object.url = button.url;
            }
            objects.push(object);
        }
    });

    return objects;
}
