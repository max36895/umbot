import { HELP_INTENT_NAME, WELCOME_INTENT_NAME, BotController } from 'umbot';

/**
 * Пример, позволяющий сохранить данные в локальном хранилище.
 * Локальное хранилище присылает Алиса; если платформа его не поддерживает,
 * ядро использует DB-адаптер, а без него — сессию в памяти процесса.
 *
 * Class LocalStorageController
 */
export class LocalStorageController extends BotController {
    constructor() {
        super();
    }

    public action(intentName: string): void {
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
                this.text = 'Сохранено!';
                // Данные нужно мержить, а не перезаписывать:
                // переопределение userData ломает сохранение в базу.
                Object.assign(this.userData, {
                    userId: this.userId,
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
