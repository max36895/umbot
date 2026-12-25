/**
 * Бюджет лимита отправки MAX при загрузке медиа.
 *
 * Загрузка незакэшированной картинки или аудио — лишний вызов Bot API (POST /uploads):
 * он резервируется слотом лимита (consumeUploadRate), иначе рассылка медиа с лимитом
 * 30 сообщений/с удваивает число вызовов API и ловит 429.
 *
 * Fake timers: пауза лимита проверяется на управляемых часах. Реальные таймеры
 * под нагрузкой машины смещали первый POST, и дельта между отправками падала
 * ниже ожидаемой (известный класс машинозависимых падений, см. ackEarly).
 */
import { Bot, BaseBotController, ISoundInfo } from '../../../src';
import { MaxAdapter, MaxRequest, MaxSound, T_MAX_APP } from '../../../src/plugins';

// Локальные пути картинок и звуков не существуют: мокаем проверки файлов,
// реальную загрузку подменяет спайн MaxRequest.upload.
jest.mock('../../../src/utils/standard/util', () => ({
    ...jest.requireActual('../../../src/utils/standard/util'),
    isFile: jest.fn().mockResolvedValue(true),
    isFileSync: jest.fn().mockReturnValue(true),
}));

const json =
    (data: unknown, status = 200) =>
    (): Promise<Response> =>
        Promise.resolve(Response.json(data, { status }));

function makeBot(): { bot: Bot; messageTimes: number[] } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    const messageTimes: number[] = [];
    bot.getAppContext().httpClient = async (url): Promise<Response> => {
        if (String(url).includes('messages')) {
            messageTimes.push(Date.now());
        }
        return json({ message: { body: { mid: 'm1' } } })();
    };
    bot.use(new MaxAdapter('max-token', { send_rate_limit: 10 }));
    return { bot, messageTimes };
}

describe('Лимит отправки MAX учитывает загрузку медиа', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('карточка с незакэшированной картинкой занимает дополнительный слот', async () => {
        const { bot, messageTimes } = makeBot();
        let markUploaded!: () => void;
        const uploadCalled = new Promise<void>((resolve) => {
            markUploaded = resolve;
        });
        jest.spyOn(MaxRequest.prototype, 'upload').mockImplementation(async () => {
            // Слот уже зарезервирован (consumeUploadRate вызывается до upload);
            // даём тесту дождаться этого момента до запуска второй отправки.
            markUploaded();
            return {
                url: 'https://upload.example',
                token: 'img-token',
            };
        });

        const withCard = new BaseBotController(bot.getAppContext());
        withCard.text = 'Смотрите';
        withCard.card.addImage('/pic.jpg', 'Фото');
        const plain = new BaseBotController(bot.getAppContext());
        plain.text = 'Просто текст';

        // Важно: вторая отправка планируется на тех же часах, без advance между
        // ними — иначе пауза лимита растворяется в искусственном +1000 мс.
        const first = bot.send(11, withCard, T_MAX_APP);
        await uploadCalled;
        const second = bot.send(13, plain, T_MAX_APP);
        await jest.advanceTimersByTimeAsync(250);
        await Promise.all([first, second]);

        expect(messageTimes).toHaveLength(2);
        // Слоты: сама отправка (100 мс) + 1 слот загрузки = 200 мс.
        expect((messageTimes[1] as number) - (messageTimes[0] as number)).toBeGreaterThanOrEqual(
            180,
        );
    });

    it('загрузка аудио занимает дополнительный слот', async () => {
        const { bot, messageTimes } = makeBot();
        jest.spyOn(MaxRequest.prototype, 'upload').mockResolvedValue({
            url: 'https://upload.example',
            token: 'audio-token',
        });

        const ctx = new BaseBotController(bot.getAppContext());
        ctx.userId = 21;
        const soundInfo: ISoundInfo = {
            usedStandardSound: false,
            text: '',
            sounds: [{ key: '#sound1#', sounds: ['/a.mp3'] }],
        };
        await MaxSound.soundProcessing(soundInfo, ctx);

        // Загрузка зарезервировала слот до старта отправки: первое сообщение
        // обязано подождать 100 мс лимита, а не уйти сразу.
        const startedAt = Date.now();
        const pending = bot.send(23, 'первая', T_MAX_APP);
        await jest.advanceTimersByTimeAsync(250);
        await pending;

        expect(messageTimes).toHaveLength(1);
        expect((messageTimes[0] as number) - startedAt).toBeGreaterThanOrEqual(90);
    });
});
