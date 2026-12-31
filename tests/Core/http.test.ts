import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { TBotResponseCb } from '../../src';
import { EventEmitter } from 'node:events';
import {
    MAX_REQUEST_SIZE,
    defaultSend,
    normalizeWebhookHeaders,
    readRequestData,
    send,
} from '../../src/core/utils/http';
import { createMockRes } from '../helpers/transportAdapters';
import { expectProjectToTypeCheck } from '../helpers/typecheck';

describe('HTTP: результат пользовательской отправки', () => {
    const request = {} as IncomingMessage;
    const state = { statusCode: 200, body: 'ok', defaultSend };

    it('возвращает исходный промис колбэка для ожидания завершения ответа', () => {
        const pending = Promise.resolve();
        const callback: TBotResponseCb = () => pending;
        expect(send(request, createMockRes(), state, callback)).toBe(pending);
    });

    it('сохраняет синхронный результат колбэка, допустимый прежним публичным типом', () => {
        const callback: TBotResponseCb = () => 42;
        expect(send(request, createMockRes(), state, callback)).toBe(42);
    });

    it('без колбэка отправляет ответ по умолчанию и возвращает undefined', () => {
        const response = createMockRes();
        expect(send(request, response, state)).toBeUndefined();
        expect(response.statusCode).toBe(200);
        expect(response.ends).toEqual(['ok']);
    });

    it('декларация отражает результат отправки, включая промис и синхронное значение', () => {
        const directory = mkdtempSync(join(tmpdir(), 'umbot-http-result-'));
        try {
            writeFileSync(
                join(directory, 'tsconfig.json'),
                JSON.stringify({
                    compilerOptions: {
                        module: 'Node16',
                        moduleResolution: 'Node16',
                        target: 'ES2023',
                        strict: true,
                        types: ['node'],
                        skipLibCheck: true,
                    },
                    include: ['consumer.ts'],
                }),
            );
            writeFileSync(
                join(directory, 'consumer.ts'),
                `import { send } from ${JSON.stringify(resolve(__dirname, '../../dist/core/utils/http'))};
import type { TBotResponseCb } from 'umbot';
type Result = ReturnType<typeof send>;
const results: Result[] = [undefined, Promise.resolve(), 42];
const legacy: TBotResponseCb = (_req, res) => res.end();
const asyncCallback: TBotResponseCb = async () => {};
void results;
void legacy;
void asyncCallback;
`,
            );
            expectProjectToTypeCheck(directory);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

/** Минимальный IncomingMessage-двойник: EventEmitter + destroy. */
function makeReq(): EventEmitter & { destroy: (error?: Error) => void } {
    const req = new EventEmitter() as EventEmitter & { destroy: (error?: Error) => void };
    req.destroy = (error?: Error): void => {
        // Настоящий destroy(error) уведомляет асинхронно; слушатель может быть
        // уже снят (cleanup перед destroy) — эмитим только при живом слушателе
        if (error && req.listenerCount('error') > 0) {
            req.emit('error', error);
        }
    };
    return req;
}

describe('HTTP: чтение тела запроса', () => {
    it('склеивает тело из нескольких чанков', async () => {
        const req = makeReq();
        const pending = readRequestData(req as never);
        req.emit('data', Buffer.from('{"update_id":'));
        req.emit('data', Buffer.from('1}'));
        req.emit('end');
        await expect(pending).resolves.toEqual({
            buffer: Buffer.from('{"update_id":1}'),
            text: '{"update_id":1}',
        });
    });

    it('ошибка стрима отклоняет чтение', async () => {
        const req = makeReq();
        const pending = readRequestData(req as never);
        req.emit('error', new Error('broken pipe'));
        await expect(pending).rejects.toThrow('broken pipe');
    });

    it('переполнение без content-length отклоняется: лимит считается по фактическим байтам', async () => {
        const req = makeReq();
        const pending = readRequestData(req as never);
        // Один чанк больше лимита: тело не пришло с заголовком content-length
        req.emit('data', Buffer.alloc(MAX_REQUEST_SIZE + 1, 97));
        await expect(pending).rejects.toThrow('Request too large');
    });
});

describe('HTTP: normalizeWebhookHeaders', () => {
    it('приводит имена заголовков к нижнему регистру', () => {
        expect(
            normalizeWebhookHeaders({
                'X-Telegram-Bot-Api-Secret-Token': 'abc',
                'Content-Type': 'json',
            }),
        ).toEqual({ 'x-telegram-bot-api-secret-token': 'abc', 'content-type': 'json' });
    });

    it('прототипно-опасные ключи не копируются в результат', () => {
        // Собственный ключ __proto__ создаётся в обход литерала объекта
        const headers: Record<string, unknown> = { 'content-type': 'json' };
        Object.defineProperty(headers, '__proto__', { value: 'spoofed', enumerable: true });
        Object.defineProperty(headers, 'constructor', { value: 'spoofed', enumerable: true });
        const normalized = normalizeWebhookHeaders(headers);
        expect(normalized).toEqual({ 'content-type': 'json' });
        // Прототип объекта не подменён: проверка подписи не может быть смещена
        expect(({} as Record<string, unknown>).spoofed).toBeUndefined();
        expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    });
});

describe('HTTP: тайм-аут чтения тела', () => {
    it('зависший запрос отклоняется по тайм-ауту 30 секунд', async () => {
        jest.useFakeTimers();
        try {
            const req = makeReq();
            const pending = readRequestData(req as never);
            const assertion = expect(pending).rejects.toThrow('Request timeout');
            jest.advanceTimersByTime(30_000);
            await assertion;
        } finally {
            jest.useRealTimers();
        }
    });
});
