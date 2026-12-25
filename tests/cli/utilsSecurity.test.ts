/**
 * Файловые гарантии CLI: `.env` в .gitignore по правилам git, запись не уходит
 * за пределы проекта через symlink/junction, висячая ссылка не маскируется
 * под отсутствующий файл.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseEnv } from 'node:util';
import { utils } from '../../cli/utils.js';
import { ENV_TEMPLATE, KNOWN_ENV_NAMES, PLATFORM_TOKEN_ENV_NAMES } from '../../cli/envTemplate.js';
import { canSymlinkFile, hasGit } from '../helpers/envCaps';

const itGit = hasGit ? it : it.skip;
const itFileSymlink = canSymlinkFile ? it : it.skip;
const itWin32 = process.platform === 'win32' ? it : it.skip;

const TMP_DIR = path.join(__dirname, '__utils_security_tmp__');

beforeEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    fs.mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe('isEnvIgnored: правила git, а не список подстрок', () => {
    it('без git: .env.* не покрывает .env, .env* покрывает', () => {
        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env.*\n');
        expect(utils.isEnvIgnored(path.join(TMP_DIR, '.env'))).toBe(false);

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env*\n');
        expect(utils.isEnvIgnored(path.join(TMP_DIR, '.env'))).toBe(true);
    });

    it('без git: negated-правило отменяет игнорирование', () => {
        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env\n!.env\n');
        expect(utils.isEnvIgnored(path.join(TMP_DIR, '.env'))).toBe(false);
    });

    itGit('в git-репозитории .env.* не считается защитой .env', () => {
        const init = spawnSync('git', ['init', '--quiet'], { cwd: TMP_DIR });
        expect(init.status).toBe(0);
        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env.*\n');
        expect(utils.isEnvIgnored(path.join(TMP_DIR, '.env'))).toBe(false);

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env\n');
        expect(utils.isEnvIgnored(path.join(TMP_DIR, '.env'))).toBe(true);
    });

    it('без git: вложенный env-файл проверяется по .gitignore от корня проекта', () => {
        const nested = path.join(TMP_DIR, 'config');
        fs.mkdirSync(nested);
        const envFile = path.join(nested, '.env');
        fs.writeFileSync(envFile, 'TOKEN=1\n');

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '.env\n');
        expect(utils.isEnvIgnored(envFile, TMP_DIR)).toBe(true);

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '/.env\n');
        expect(utils.isEnvIgnored(envFile, TMP_DIR)).toBe(false);

        fs.writeFileSync(path.join(TMP_DIR, '.gitignore'), '/config/.env\n');
        expect(utils.isEnvIgnored(envFile, TMP_DIR)).toBe(true);
    });
});

describe('безопасная запись: symlink/junction', () => {
    itFileSymlink('writeEnvSecure отклоняет висячую ссылку и не создаёт цель', () => {
        const link = path.join(TMP_DIR, '.env');
        const target = path.join(TMP_DIR, 'outside.env');
        fs.symlinkSync(target, link);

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

    itWin32(
        'isSymlink видит junction, даже когда lstat сообщает обычную папку (Node 20 Windows)',
        () => {
            const outside = path.join(TMP_DIR, 'outside-dir');
            const link = path.join(TMP_DIR, 'junction-fallback');
            fs.mkdirSync(outside);
            fs.symlinkSync(outside, link, 'junction');
            const nodeFs = require('node:fs') as typeof fs;
            const lstat = jest.spyOn(nodeFs, 'lstatSync').mockReturnValueOnce({
                isSymbolicLink: () => false,
                isDirectory: () => true,
            } as fs.Stats);
            try {
                expect(utils.isSymlink(link)).toBe(true);
            } finally {
                lstat.mockRestore();
            }
        },
    );

    it('writeProjectFile пишет обычный файл внутри проекта', () => {
        const root = path.join(TMP_DIR, 'project-ok');
        fs.mkdirSync(root);
        const file = path.join(root, 'src', 'index.ts');

        utils.writeProjectFile(root, file, 'console.log(1);');

        expect(fs.readFileSync(file, 'utf8')).toBe('console.log(1);');
    });
});

describe('mergeEnvFile: заполнение без потери формата', () => {
    it('заполняет пустые export без дублей', () => {
        const envPath = path.join(TMP_DIR, '.env');
        fs.writeFileSync(envPath, 'export A=\nexport B=\n');
        utils.mergeEnvFile(envPath, [
            { envName: 'A', value: 'one' },
            { envName: 'B', value: 'two' },
        ]);
        expect(fs.readFileSync(envPath, 'utf8')).toBe('export A=one\nexport B=two\n');
    });

    it('сохраняет непустой export и заполняет только фактически пустые переменные', () => {
        const envPath = path.join(TMP_DIR, '.env');
        fs.writeFileSync(envPath, 'export A=existing\nB= # описание\nC=""\n');

        const result = utils.mergeEnvFile(envPath, [
            { envName: 'A', value: 'replacement' },
            { envName: 'B', value: 'filled' },
            { envName: 'C', value: 'quoted' },
        ]);

        expect(result).toEqual({ created: false, added: [], filled: ['B', 'C'] });
        const content = fs.readFileSync(envPath, 'utf8');
        expect(parseEnv(content)).toEqual({ A: 'existing', B: 'filled', C: 'quoted' });
        expect(content).toContain('# описание');
    });

    it('сохраняет многострочное значение со строкой, похожей на пустое объявление', () => {
        const envPath = path.join(TMP_DIR, '.env');
        const original = 'A=\nNOTES="начало\nA=\nконец"\n';
        fs.writeFileSync(envPath, original);

        utils.mergeEnvFile(envPath, [{ envName: 'A', value: 'filled' }]);

        const content = fs.readFileSync(envPath, 'utf8');
        expect(content).toContain('NOTES="начало\nA=\nконец"');
        expect(parseEnv(content)).toEqual({ A: 'filled', NOTES: 'начало\nA=\nконец' });
    });

    it('учитывает правку .env перед получением снимка для записи', () => {
        const envPath = path.join(TMP_DIR, '.env');
        fs.writeFileSync(envPath, 'A=original\n');
        const nodeFs = require('node:fs') as typeof fs;
        const lstatSync = nodeFs.lstatSync;
        const stat = jest.spyOn(nodeFs, 'lstatSync').mockImplementationOnce((file, options) => {
            fs.writeFileSync(envPath, 'A=updated\n');
            return lstatSync(file, options);
        });
        try {
            utils.mergeEnvFile(envPath, [{ envName: 'B', value: 'new' }]);
            expect(parseEnv(fs.readFileSync(envPath, 'utf8'))).toEqual({ A: 'updated', B: 'new' });
        } finally {
            stat.mockRestore();
        }
    });

    it('заполняет пустое значение, дописывает новое и сохраняет CRLF', () => {
        const envPath = path.join(TMP_DIR, '.env');
        fs.writeFileSync(envPath, 'A=\r\nB=1\r\n');

        const result = utils.mergeEnvFile(envPath, [
            { envName: 'A', value: 'x' },
            { envName: 'B', value: 'ignored' },
            { envName: 'C', value: '2' },
        ]);

        expect(result).toEqual({ created: false, added: ['C'], filled: ['A'] });
        expect(fs.readFileSync(envPath, 'utf8')).toBe('A=x\r\nB=1\r\nC=2\r\n');
    });

    it('не дублирует переменную из двух источников: непустое значение перекрывает плейсхолдер', () => {
        const envPath = path.join(TMP_DIR, '.env');

        const result = utils.mergeEnvFile(envPath, [
            { envName: 'TELEGRAM_TOKEN', value: '123:ABC' },
            { envName: 'TELEGRAM_TOKEN', value: '' },
            { envName: 'HTTP_AUTHORIZATION', value: 'Bearer secret' },
            { envName: 'HTTP_AUTHORIZATION', value: '' },
        ]);

        expect(result).toEqual({
            created: true,
            added: ['TELEGRAM_TOKEN', 'HTTP_AUTHORIZATION'],
            filled: [],
        });
        const content = fs.readFileSync(envPath, 'utf8');
        expect(parseEnv(content)).toEqual({
            TELEGRAM_TOKEN: '123:ABC',
            HTTP_AUTHORIZATION: 'Bearer secret',
        });
        expect(content.match(/^TELEGRAM_TOKEN=/gm)).toHaveLength(1);
        expect(content.match(/^HTTP_AUTHORIZATION=/gm)).toHaveLength(1);
    });

    it('заполняет последнее объявление пустого ключа, которое читает parseEnv', () => {
        const envPath = path.join(TMP_DIR, '.env');
        fs.writeFileSync(envPath, 'TELEGRAM_TOKEN=old\nTELEGRAM_TOKEN=\n');

        const result = utils.mergeEnvFile(envPath, [{ envName: 'TELEGRAM_TOKEN', value: 'new' }]);

        expect(result.filled).toEqual(['TELEGRAM_TOKEN']);
        expect(parseEnv(fs.readFileSync(envPath, 'utf8'))).toEqual({ TELEGRAM_TOKEN: 'new' });
    });
});

describe('formatEnvValue: безопасная запись значений .env', () => {
    it('заключает в кавычки пробелы, « #» и внешние кавычки', () => {
        expect(utils.formatEnvValue('plain')).toBe('plain');
        expect(parseEnv('A=' + utils.formatEnvValue('pass#word')).A).toBe('pass#word');
        expect(parseEnv('A=' + utils.formatEnvValue('`secret`')).A).toBe('`secret`');
        expect(() => utils.formatEnvValue('a\' b" #`')).toThrow(/без потерь/);
        expect(utils.formatEnvValue('p@ss #1')).toBe('"p@ss #1"');
        expect(utils.formatEnvValue("'quoted'")).toBe('"\'quoted\'"');
        expect(utils.formatEnvValue('a"b #c')).toBe("'a\"b #c'");
    });
});

describe('envTemplate: единый список токенов', () => {
    it('каждая платформенная переменная есть в шаблоне и облачном allowlist', () => {
        for (const envName of Object.values(PLATFORM_TOKEN_ENV_NAMES)) {
            expect(ENV_TEMPLATE).toMatch(new RegExp(`^${envName}=`, 'm'));
            expect(KNOWN_ENV_NAMES).toContain(envName);
        }
    });
});
