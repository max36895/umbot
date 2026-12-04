import {
    asRegExp,
    buildStressRequest,
    slotFor,
    stressParticipant,
} from '../../benchmark/comparison/runner';

describe('Сценарии стенда сравнения', () => {
    it('регистрирует строковый или регулярный слот для обычного прогона', () => {
        expect(slotFor({ kind: 'text' }, 3)).toBe('cmd_3_');
        expect(slotFor({ kind: 'regex' }, 4)).toEqual(/zz_cmd_4_\d+/);
    });

    it('дожидается подготовки выбранного участника и передаёт смешанный сценарий с fallback', async () => {
        const instance = {};
        const setup = jest.fn(async () => {});
        const unused = jest.fn();
        // runner — JS без деклараций: возвращает участника с текущим инстансом.
        const participant = (await stressParticipant(
            {
                umbot: {},
                competitors: [
                    { name: 'unused', make: unused },
                    { name: 'selected', make: async (): Promise<object> => instance, setup },
                ],
            },
            'selected',
        )) as unknown as { currentInst: object };
        expect(unused).not.toHaveBeenCalled();
        expect(participant.currentInst).toBe(instance);
        expect(setup).toHaveBeenCalledWith(instance, {
            cmds: 1000,
            kind: 'mixed',
            hit: 'fallback',
        });
    });

    it('маршрутизирует стресс-микс к разным слотам и оставляет незнакомое сообщение для fallback', () => {
        const scenario = { cmds: 1000, kind: 'mixed' };
        const patterns = Array.from({ length: scenario.cmds }, (_, i) =>
            asRegExp(slotFor(scenario, i)),
        );
        const routes = Array.from({ length: 20 }, (_, i) =>
            patterns.findIndex((pattern) => pattern.test(buildStressRequest(i))),
        );
        expect(routes).toEqual([...Array(13).fill(500), ...Array(5).fill(501), -1, -1]);
        expect(patterns.findIndex((pattern) => pattern.test('zz_cmd_501_без_числа'))).toBe(-1);
    });

    it('выдаёт ошибку для неизвестного участника', async () => {
        await expect(stressParticipant({ umbot: {}, competitors: [] }, 'unknown')).rejects.toThrow(
            'Участник "unknown" не найден',
        );
    });
});
