/**
 * Пробы окружения для тестов CLI и файловых гарантий.
 *
 * Раньше тесты при недоступности git или symlink молча делали `return` —
 * Jest считал их зелёными без единого ассерта. Здесь возможность проверяется
 * один раз при загрузке модуля, а тест помечается явным `it.skip`.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** В системе доступен git CLI. */
export const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

function probeSymlink(kind: 'file' | 'dir'): boolean {
    const dir = mkdtempSync(join(tmpdir(), 'umbot-cap-'));
    try {
        if (kind === 'file') {
            symlinkSync(join(dir, 'target'), join(dir, 'link'));
        } else {
            const target = join(dir, 'target-dir');
            mkdirSync(target);
            symlinkSync(
                target,
                join(dir, 'link'),
                process.platform === 'win32' ? 'junction' : 'dir',
            );
        }
        return true;
    } catch {
        return false;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** Можно создать симлинк на файл (на Windows нужны права/Developer Mode). */
export const canSymlinkFile = probeSymlink('file');

/** Можно создать ссылку на каталог (junction на Windows, symlink на POSIX). */
export const canSymlinkDir = probeSymlink('dir');
