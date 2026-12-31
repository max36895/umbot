import { restoreJsonInteger } from '../../src/utils/standard/jsonSourceInteger';

function read(source: string): unknown {
    const parsed: Record<string, unknown> = JSON.parse(source);
    restoreJsonInteger(parsed, source, 'message_token');
    return parsed.message_token;
}

describe('restoreJsonInteger', () => {
    it.each([
        ['{"message_token":4912661846655238145}', '4912661846655238145'],
        ['{"message_token":-4912661846655238145}', '-4912661846655238145'],
        ['{"message_token":42}', 42],
        ['{"message_token":"4912661846655238145"}', '4912661846655238145'],
        ['{"message_token":4912661846655238145.5}', Number('4912661846655238145.5')],
        ['{"message_token":4912661846655238145e2}', Number('4912661846655238145e2')],
        [
            '{"message_token":4912661846655238145,"nested":{"message_token":4912661846655238146}}',
            '4912661846655238145',
        ],
        [
            '{"message_token":4912661846655238145,"message_\\u0074oken":4912661846655238146}',
            '4912661846655238146',
        ],
        [
            '{"other":"message_token","message_token":4912661846655238145,"text":"escaped \\"quote"}',
            '4912661846655238145',
        ],
    ])('сохраняет семантику JSON для %s', (source, expected) => {
        expect(read(source)).toBe(expected);
    });

    it('восстанавливает ID при больших пробельных полях без регулярных выражений', () => {
        const whitespace = ' \r\n\t'.repeat(65_536);
        expect(
            read(
                `{"other":"message_token"${whitespace},"message_token"${whitespace}:${whitespace}4912661846655238145${whitespace}}`,
            ),
        ).toBe('4912661846655238145');
    });
});
