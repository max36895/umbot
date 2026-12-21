/**
 * Ленивое подключение модулей: модуль грузится при первом обращении и только один раз.
 */
import { writeFileSync } from 'fs';
import { join } from 'path';
import { getCrypto, lazyModule } from '../../src/utils/lazyModule';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const globalProbe = globalThis as unknown as { __umbotLazyProbe?: number };

describe('lazyModule', () => {
    let dir: string;

    beforeEach(() => {
        dir = createTestDir('lazyModule');
    });

    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('подключает модуль при первом обращении и запоминает его', () => {
        const file = join(dir, 'probe.js');
        writeFileSync(
            file,
            'globalThis.__umbotLazyProbe = (globalThis.__umbotLazyProbe ?? 0) + 1; module.exports = { value: 42 };',
        );
        const getProbe = lazyModule(() => require(file) as { value: number });
        expect(globalProbe.__umbotLazyProbe).toBeUndefined();

        const probe = getProbe();

        expect(probe.value).toBe(42);
        expect(globalProbe.__umbotLazyProbe).toBe(1);
        expect(getProbe()).toBe(probe);
        expect(globalProbe.__umbotLazyProbe).toBe(1);
    });

    it('возвращает тот же экземпляр встроенного модуля, что и require', () => {
        const getOs = lazyModule(() => require('node:os') as typeof import('node:os'));

        expect(getOs()).toBe(require('node:os'));
        expect(getOs().EOL).toBe(require('node:os').EOL);
    });

    it('getCrypto отдаёт модуль node:crypto', () => {
        expect(getCrypto()).toBe(require('node:crypto'));
        expect(getCrypto()).toBe(getCrypto());
    });
});
