import { HELP_INTENT_NAME, WELCOME_INTENT_NAME, BotController } from 'umbot';

/**
 * Стандартный пример приложения.
 * Отвечает на команды:
 *  - Привет
 *  - Пока
 *  - Список
 *  - Карточка
 *
 * Class StandardController
 */
export class StandardController extends BotController {
    constructor() {
        super();
    }

    public action(intentName: string, isCommand: boolean, isStep: boolean): void {
        // Команды из index.ts (например, "что сохранено") уже сформировали
        // ответ: не перетираем его веткой default.
        if (isCommand || isStep) {
            return;
        }
        switch (intentName) {
            case WELCOME_INTENT_NAME:
                this.text = 'Привет';
                break;

            case HELP_INTENT_NAME:
                this.text = 'Помощь';
                break;

            case 'bigImage':
                this.text = '';
                this.tts = 'Большая картинка';
                this.card.addImage('565656/78878', 'Заголовок изображения', 'Описание изображения');
                break;

            case 'list':
                this.tts = 'Галерея из нескольких изображений';
                this.card.title = 'Галерея';
                this.card.addImage('565656/78878', 'Элемент с картинкой"', 'Описание изображения');
                this.card.addImage(null, 'Элемент без изображения', 'Описание изображения');
                this.card.button.addBtn('Текст в footer');
                break;

            case 'save':
                this.text = 'Сохранено! Проверьте командой "что сохранено".';
                // Данные нужно мержить, а не перезаписывать: адаптер БД хранит
                // ссылку на объект userData и сохраняет его в конце запроса.
                Object.assign(this.userData, {
                    saved: this.userCommand,
                });
                break;

            case 'by':
                this.text = 'Пока пока!';
                this.isEnd = true;
                break;

            default:
                this.text = 'Команда не найдена!';
                break;
        }
    }
}
