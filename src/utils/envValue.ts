/**
 * Значение одной строки .env. Внешние кавычки ограничивают значение, пробел перед # открывает комментарий.
 * Генератор встраивает эту функцию в автономный deploy.js, поэтому все зависимости локальны.
 */
export function parseEnvValue(raw: string): string | undefined {
    const value = raw.trim();
    if (!value || value.startsWith('#')) {
        return undefined;
    }
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === '`') {
        for (let i = 1; i < value.length; i++) {
            if (value[i] !== quote) {
                continue;
            }
            if (i === value.length - 1 || /^\s+#/u.test(value.slice(i + 1))) {
                return value.slice(1, i);
            }
        }
    }
    const comment = value.search(/\s#/u);
    return comment < 0 ? value : value.slice(0, comment).trimEnd();
}
