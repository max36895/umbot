/**
 * Сверяет перечисление EMetric с таблицей метрик в справочнике API.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EMetric } from '../../src';

const API_REFERENCE = resolve(__dirname, '../../src/docs/api-reference.md');

/** Текст раздела «Метрики» до следующего заголовка второго уровня. */
function metricsSection(markdown: string): string {
    return markdown.split('## Метрики')[1]?.split(/\n## /)[0] ?? '';
}

/** Имена EMetric, упомянутые в разделе «Метрики» справочника. */
function documentedMetrics(): string[] {
    const markdown = readFileSync(API_REFERENCE, 'utf8');
    const section = metricsSection(markdown);
    return [...section.matchAll(/`EMetric\.([A-Z_]+)`/gu)].map((match) => match[1]!);
}

describe('документация метрик', () => {
    it('таблица справочника покрывает все константы EMetric', () => {
        const documented = new Set(documentedMetrics());
        const missing = Object.keys(EMetric).filter((name) => !documented.has(name));
        expect(missing).toEqual([]);
    });

    it('в таблице нет констант, которых нет в EMetric', () => {
        const known = new Set(Object.keys(EMetric));
        const stale = documentedMetrics().filter((name) => !known.has(name));
        expect(stale).toEqual([]);
    });

    it('каждая строка таблицы имеет все колонки, включая labels', () => {
        const markdown = readFileSync(API_REFERENCE, 'utf8');
        const section = metricsSection(markdown);
        // Строки таблицы «Метрики»: | Метрика | Константа | Значение | Labels |.
        const rows = section.split('\n').filter((line) => line.includes('`EMetric.'));
        expect(rows.length).toBe(Object.keys(EMetric).length);
        for (const row of rows) {
            const columns = row.split('|').map((column) => column.trim());
            // | a | b | c | d | → ['', 'a', 'b', 'c', 'd', '']: 6 элементов, 4 заполнены.
            expect(columns.length).toBe(6);
            expect(columns.slice(1, 5).every((column) => column.length > 0)).toBe(true);
        }
    });
});
