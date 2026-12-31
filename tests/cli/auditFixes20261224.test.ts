/**
 * Регрессии аудита 24.12.2026 по CLI и генератору flow.json.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateFromFlow, validateFlowSchema } from '../../cli/flowGenerator';
import { runDoctor } from '../../cli/controllers/DoctorController.js';
import { main } from '../../cli/controllers/ConsoleController.js';
import { ENV_TEMPLATE, KNOWN_ENV_NAMES } from '../../cli/envTemplate.js';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const runMain = main as (
    params: { command?: string | null; appName?: string | null },
    argv: string[],
) => Promise<void>;

function writeFlow(dir: string, name: string, doc: Record<string, unknown>): string {
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(doc), 'utf8');
    return file;
}

describe('CLI: doctor, флаги и шаблон .env', () => {
    it('doctor проверяет Node по engines проекта, а не CLI', async () => {
        const dir = createTestDir('cli-doctor-node');
        fs.writeFileSync(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'proj', engines: { node: '>=99.0.0' } }),
        );
        const lines: string[] = [];
        try {
            const result = await runDoctor({
                cwd: dir,
                offline: true,
                print: (line: string) => lines.push(line),
            });
            expect(lines.join('\n')).toContain('проект требует >=99.0.0');
            expect(result.errors).toBeGreaterThan(0);
        } finally {
            await removeTestDir(dir);
        }
    });

    it('doctor предупреждает о неразобранном engines.node проекта', async () => {
        const dir = createTestDir('cli-doctor-node-unparsed');
        fs.writeFileSync(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'proj', engines: { node: '20.x' } }),
        );
        const lines: string[] = [];
        try {
            const result = await runDoctor({
                cwd: dir,
                offline: true,
                print: (line: string) => lines.push(line),
            });
            expect(lines.join('\n')).toContain('не разобрано');
            expect(result.errors).toBe(0);
            expect(result.warnings).toBeGreaterThan(0);
        } finally {
            await removeTestDir(dir);
        }
    });

    it('отклоняет неизвестные и неприменимые флаги', async () => {
        await expect(
            runMain({ command: 'create', appName: 'x' }, [
                'node',
                'cli',
                'create',
                'x',
                '--minmal',
            ]),
        ).rejects.toThrow('не поддерживается');
        await expect(
            runMain({ command: 'create', appName: 'x' }, [
                'node',
                'cli',
                'create',
                'x',
                '--usecloud',
            ]),
        ).rejects.toThrow('не поддерживается');
        await expect(
            runMain({ command: 'validate', appName: 'x' }, [
                'node',
                'cli',
                'validate',
                'flow.json',
                '--bogus',
            ]),
        ).rejects.toThrow('не поддерживается');
    });

    it('шаблон .env содержит SPEECH_KIT_TOKEN без дублей в KNOWN_ENV_NAMES', () => {
        expect(ENV_TEMPLATE).toContain('SPEECH_KIT_TOKEN=');
        expect(KNOWN_ENV_NAMES).toContain('SPEECH_KIT_TOKEN');
        expect(new Set(KNOWN_ENV_NAMES).size).toBe(KNOWN_ENV_NAMES.length);
    });
});

describe('flowGenerator: валидация и переходы', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('audit-flow-20261224');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('ловит button.type, дубликаты имён/ролей и ребро без type', () => {
        const file = writeFlow(dir, 'bad', {
            name: 'bad',
            nodes: [
                {
                    id: 'c1',
                    type: 'command',
                    name: 'go',
                    slots: ['go'],
                    role: 'welcome',
                    response: { text: '1', buttons: [{ title: 'x', type: 'bogus' }] },
                },
                { id: 'c2', type: 'command', name: 'go', slots: ['go2'], role: 'welcome' },
                { id: 's1', type: 'step', name: 'ask', prompt: { text: '?' } },
            ],
            edges: [{ from: 'c1', to: 's1' }],
        });
        const errors = validateFlowSchema(file).join('\n');
        expect(errors).toContain('buttons[0].type: ожидается action или link');
        expect(errors).toContain('дублирующееся имя command "go"');
        expect(errors).toContain('роль "welcome" уже занята');
        expect(errors).toContain('edges[0]: отсутствует type');
    });

    it('ловит общее имя command/step и роль из имени и role', () => {
        const file = writeFlow(dir, 'collisions', {
            name: 'collisions',
            nodes: [
                {
                    id: 'c1',
                    type: 'command',
                    name: 'welcome',
                    slots: ['welcome'],
                    response: { text: '1' },
                },
                {
                    id: 'c2',
                    type: 'command',
                    name: 'help',
                    slots: ['help'],
                    role: 'welcome',
                    response: { text: '2' },
                },
                { id: 's1', type: 'step', name: 'welcome', prompt: { text: '?' } },
            ],
            edges: [],
        });
        const errors = validateFlowSchema(file).join('\n');
        expect(errors).toContain('дублирующееся имя step "welcome"');
        expect(errors).toContain('роль "welcome" уже занята');
    });

    it('JSON null возвращает ошибку схемы, а не падает', () => {
        const file = path.join(dir, 'null.json');
        fs.writeFileSync(file, 'null', 'utf8');
        expect(validateFlowSchema(file)).toEqual(['flow.json должен быть JSON-объектом']);
    });

    it('предупреждает о полях, которые генератор игнорирует', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const file = writeFlow(dir, 'ignored', {
                name: 'ignored',
                nodes: [
                    {
                        id: 's1',
                        type: 'step',
                        name: 'ask',
                        prompt: { text: '?' },
                        response: { text: 'не используется' },
                    },
                ],
                fallback: { text: 'нет', buttons: [{ title: 'Кнопка' }] },
                edges: [],
            });
            expect(validateFlowSchema(file)).toEqual([]);
            const logged = JSON.stringify(warn.mock.calls);
            expect(logged).toContain('response у step не используется');
            expect(logged).toContain('fallback');
        } finally {
            warn.mockRestore();
        }
    });

    it('переход через цепочку длиннее 20 блоков не теряется', () => {
        const nodes: Array<Record<string, unknown>> = [
            {
                id: 'start',
                type: 'command',
                name: 'start',
                slots: ['старт'],
                response: { text: 'go' },
            },
        ];
        const edges: Array<Record<string, unknown>> = [];
        const count = 25;
        for (let i = 0; i < count; i++) {
            nodes.push({ id: `r${i}`, type: 'response', name: `r${i}`, response: { text: '' } });
            edges.push({ from: i === 0 ? 'start' : `r${i - 1}`, to: `r${i}`, type: 'next' });
        }
        nodes.push({ id: 'finish', type: 'command', name: 'finish', slots: ['финиш'] });
        edges.push({ from: `r${count - 1}`, to: 'finish', type: 'next' });
        const jsonPath = writeFlow(dir, 'longchain', { name: 'longchain', nodes, edges });
        const out = path.join(dir, 'out');
        generateFromFlow(jsonPath, out);
        const code = fs.readFileSync(path.join(out, 'src', 'index.ts'), 'utf8');
        expect(code).toContain("ctrl.thisIntentName = 'finish'");
    });
});
