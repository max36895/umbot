import { Sound, BaseBotController, SoundConstants } from '../../src';
import { T_ALISA, AlisaSound, MarusiaSound, pUtils } from '../../src/plugins';

const botController = new BaseBotController();
botController.appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
botController.appType = T_ALISA;

describe('sound', () => {
    it('AlisaSound getPause', () => {
        expect(SoundConstants.getPause(1)).toEqual('#pause_<[1]>#');
        expect(SoundConstants.getPause(10)).toEqual('#pause_<[10]>#');
        expect(SoundConstants.getPause(100)).toEqual('#pause_<[100]>#');
        expect(SoundConstants.getPause(1000)).toEqual('#pause_<[1000]>#');

        expect(pUtils.getPause(SoundConstants.getPause(1))).toEqual('sil <[1]>');
        expect(pUtils.getPause(SoundConstants.getPause(10))).toEqual('sil <[10]>');
        expect(pUtils.getPause(SoundConstants.getPause(100))).toEqual('sil <[100]>');
        expect(pUtils.getPause(SoundConstants.getPause(1000))).toEqual('sil <[1000]>');
    });

    it('pUtils.removeSound', () => {
        const speakAudio = '<speaker audio="alice-sounds-game-win-1.opus">';
        const speakEffect = '<speaker effect="alice-sounds-game-win-1.opus">';
        const pause = pUtils.getPause(SoundConstants.getPause(12));
        expect(pUtils.removeSound(`${speakAudio}1${speakAudio}`)).toEqual('1');
        expect(pUtils.removeSound(`${speakEffect}1${speakEffect}`)).toEqual('1');
        expect(pUtils.removeSound(`${pause}1${pause}`)).toEqual('1');
        expect(pUtils.removeSound(`${speakEffect}1${speakAudio}1${pause}`)).toEqual('11');
    });

    it('разметка звуков не даёт квадратичного просмотра на <speaker без >', () => {
        // Старый шаблон `<speaker[^>]*>` на цепочке из 32 000 символов
        // блокировал поток на 3,8 с; с `[^<>]*` обход линеен.
        const malformed = '<speaker'.repeat(20000);
        const started = Date.now();
        expect(pUtils.stripSoundMarkup(malformed)).toBe(malformed);
        expect(pUtils.removeSound(malformed)).toBe(malformed);
        expect(Date.now() - started).toBeLessThan(1000);
    });

    it('soundProcessing без контроллера остаётся синхронной строкой', () => {
        const makeInfo = (): { text: string; usedStandardSound: boolean; sounds: [] } => ({
            text: 'Привет #game_win#',
            usedStandardSound: true,
            sounds: [],
        });
        const alisa = AlisaSound.soundProcessing(makeInfo());
        expect(alisa).toMatch(/^Привет <speaker audio="alice-sounds-game-win-[123]\.opus">$/);
        const marusia = MarusiaSound.soundProcessing(makeInfo());
        expect(marusia).toMatch(/^Привет <speaker audio="marusia-sounds\/game-win-[123]">$/);
    });

    it('getSounds', async () => {
        const sound = new Sound();
        expect(await sound.getSounds('hello', AlisaSound.soundProcessing, botController)).toEqual(
            'hello',
        );
        sound.sounds = [
            {
                key: '[{test}]',
                sounds: ['<my_Sound>'],
            },
        ];
        expect(await sound.getSounds('hello', AlisaSound.soundProcessing, botController)).toEqual(
            'hello',
        );
        expect(
            await sound.getSounds(
                'hello [{test}] listen',
                AlisaSound.soundProcessing,
                botController,
            ),
        ).toEqual('hello <my_Sound> listen');
        expect(
            await sound.getSounds(
                'hello [{test}] listen',
                () => {
                    return null;
                },
                botController,
            ),
        ).toEqual('hello [{test}] listen');
    });

    it('вычищает оставшиеся плейсхолдеры, не съедая соседние ключи и пробелы', async () => {
        const sound = new Sound();
        const echo = (info: { text: string }): string => info.text;
        expect(await sound.getSounds('a #one# #two# b', echo, botController)).toEqual('a b');
        expect(await sound.getSounds('#a##b#', echo, botController)).toEqual('');
        expect(await sound.getSounds('привет #ключ-1# пока', echo, botController)).toEqual(
            'привет пока',
        );
        expect(await sound.getSounds('a  b #x# c', echo, botController)).toEqual('a  b c');
        expect(await sound.getSounds('a #x#  b', echo, botController)).toEqual('a b');
    });
});
