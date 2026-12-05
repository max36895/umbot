/**
 * Файловые гарантии CLI: `.env` в .gitignore по правилам git, запись не уходит
 * за пределы проекта через symlink/junction, висячая ссылка не маскируется
 * под отсутствующий файл.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { utils } from '../../cli/utils.js';

const TMP_DIR = path.join(__dirname, '__utils_security_tmp__');

beforeEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    fs.mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('isEnvIgnored: правила git, а не список подстрок', () => {
    it('без git: .env.* не покрывает .env, .env* покрывает', () => {
        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env.*\n');
        expect(utils.isEnvIgnored(TMP_DIR)).toBe(false);

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env*\n');
        expect(utils.isEnvIgnored(TMP_DIR)).toBe(true);
    });

    it('без git: negated-правило отменяет игнорирование', () => {
        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env\n!.env\n');
        expect(utils.isEnvIgnored(TMP_DIR)).toBe(false);
    });

    it('в git-репозитории .env.* не считается защитой .env', () => {
        const init = spawnSync('git', ['init', '--quiet'], { cwd: TMP_DIR });
        if (init.status !== 0) {
            return;
        }
        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env.*\n');
        expect(utils.isEnvIgnored(TMP_DIR)).toBe(false);

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env\n');
        expect(utils.isEnvIgnored(TMP_DIR)).toBe(true);
    });
});

describe('безопасная запись: symlink/junction', () => {
    it('writeEnvSecure отклоняет висячую ссылку и не создаёт цель', () => {
        const link = path.join(TMP_DIR, '.env');
        const target = path.join(TMP_DIR, 'outside.env');
        try {
            fs.symlinkSync(target, link);
        } catch {
            // Windows без прав на symlink — проверка остаётся на POSIX/CI.
            return;
        }

        expect(() => utils.writeEnvSecure(link, 'TOKEN=secret\n')).toThrow(/ссылк/);
        expect(fs.existsSync(target)).toBe(false);
    });

    it('writeProjectFile не пишет через junction, ведущий из проекта', () => {
        const root = path.join(TMP_DIR, 'project');
        const victim = path.join(TMP_DIR, 'victim');
        fs.mkdirSync(root);
        fs.mkdirSync(victim);
        fs.symlinkSync(
            victim,
            path.join(root, 'src'),
            process.platform === 'win32' ? 'junction' : 'dir',
        );

        expect(() =>
            utils.writeProjectFile(root, path.join(root, 'src', 'index.ts'), 'console.log(1);'),
        ).toThrow(/выходит за пределы/);
        expect(fs.existsSync(path.join(victim, 'index.ts'))).toBe(false);
    });

    it('writeProjectFile пишет обычный файл внутри проекта', () => {
        const root = path.join(TMP_DIR, 'project-ok');
        fs.mkdirSync(root);
        const file = path.join(root, 'src', 'index.ts');

        utils.writeProjectFile(root, file, 'console.log(1);');

        expect(fs.readFileSync(file, 'utf8')).toBe('console.log(1);');
    });
});
