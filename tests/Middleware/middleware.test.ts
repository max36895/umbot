import { authGuard, requestId, maintenance, ipFilter } from '../../src/middleware';
import { BaseBotController, BotController } from '../../src/controller';
import { AppContext } from '../../src/core';

describe('middleware', () => {
    function makeCtx(): BotController {
        const appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        return new BaseBotController(appContext);
    }
    function makeNext(): { called: boolean; fn: () => Promise<void> } {
        const state = { called: false };
        return {
            get called(): boolean {
                return state.called;
            },
            fn: async (): Promise<void> => {
                state.called = true;
            },
        };
    }

    describe('authGuard', () => {
        it('пропускает, когда check возвращает true', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await authGuard(() => true)(ctrlOrCtx(ctx), next.fn);

            expect(next.called).toBe(true);
            expect(ctx.text).toBe('');
        });

        it('блокирует с deniedText, когда check возвращает false', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await authGuard(() => false, { deniedText: 'Нет доступа' })(ctrlOrCtx(ctx), next.fn);

            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Нет доступа');
        });

        it('блокирует, если check выбросил исключение', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await authGuard(
                () => {
                    throw new Error('db exploded');
                },
                { deniedText: 'Ошибка авторизации' },
            )(ctrlOrCtx(ctx), next.fn);

            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Ошибка авторизации');
        });

        it('использует текст по умолчанию, когда deniedText не задан', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await authGuard(() => false)(ctrlOrCtx(ctx), next.fn);

            expect(ctx.text).toBe('Доступ запрещён.');
        });

        it('поддерживает async check', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await authGuard(async () => {
                await new Promise((r) => setTimeout(r, 10));
                return true;
            })(ctrlOrCtx(ctx), next.fn);

            expect(next.called).toBe(true);
        });
    });

    describe('requestId', () => {
        it('проставляет platformOptions.requestId', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await requestId()(ctx, next.fn);

            expect(next.called).toBe(true);
            const rid = (ctx.platformOptions as Record<string, unknown>).requestId;
            expect(typeof rid).toBe('string');
            expect((rid as string).length).toBeGreaterThan(10);
        });

        it('каждый запрос получает новый id', async () => {
            const ctx1 = makeCtx();
            const ctx2 = makeCtx();
            await requestId()(ctx1, () => Promise.resolve());
            await requestId()(ctx2, () => Promise.resolve());
            expect((ctx1.platformOptions as Record<string, unknown>).requestId).not.toEqual(
                (ctx2.platformOptions as Record<string, unknown>).requestId,
            );
        });

        it('сохраняет последний id в appContext.lastRequestId', async () => {
            const ctx = makeCtx();
            await requestId()(ctx, () => Promise.resolve());
            expect(ctx.appContext.lastRequestId).toBe(ctx.platformOptions.requestId);
        });

        it('возвращает промис next() как есть, без собственного async-кадра', () => {
            const ctx = makeCtx();
            const chain = Promise.resolve();

            const result = requestId()(ctx, () => chain);

            // Тот же объект промиса: ожидание rest-цепочки не добавляет микротасков.
            expect(result).toBe(chain);
        });
    });

    describe('maintenance', () => {
        it('пропускает, когда check возвращает false', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await maintenance(() => false)(ctx, next.fn);

            expect(next.called).toBe(true);
            expect(ctx.text).toBe('');
        });

        it('блокирует запрос, когда check возвращает true', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await maintenance(() => true, { message: 'На обслуживании' })(ctx, next.fn);

            expect(next.called).toBe(false);
            expect(ctx.text).toBe('На обслуживании');
        });

        it('при ошибке в check — пропускает (не ломает работу бота)', async () => {
            const ctx = makeCtx();
            const next = makeNext();

            await maintenance(() => {
                throw new Error('Сервис-чек упал');
            })(ctx, next.fn);

            expect(next.called).toBe(true);
            expect(ctx.text).toBe('');
        });

        it('поддерживает async check', async () => {
            const ctx = makeCtx();
            const next = makeNext();
            let down = false;

            const mw = maintenance(async () => down);
            await mw(ctx, next.fn);
            expect(next.called).toBe(true);

            down = true;
            const next2 = makeNext();
            await mw(ctx, next2.fn);
            expect(next2.called).toBe(false);
        });
    });

    describe('ipFilter', () => {
        function makeCtxWithIp(ip: string | null): BotController {
            const appContext = new AppContext();
            appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const ctx = new BaseBotController(appContext);
            if (ip) {
                // IP заполняется фреймворком в webhookHandle из сокета HTTP-запроса
                ctx.platformOptions.clientIp = ip;
            }
            return ctx;
        }

        it('whitelist: пропускает разрешённый IP', async () => {
            const ctx = makeCtxWithIp('192.168.1.10');
            const next = makeNext();
            await ipFilter({ whitelist: ['192.168.1.0/24'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('whitelist: блокирует IP не из списка', async () => {
            const ctx = makeCtxWithIp('10.0.0.5');
            const next = makeNext();
            await ipFilter({ whitelist: ['192.168.1.0/24'], deniedText: 'No' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('No');
        });

        it('whitelist из одних невалидных CIDR блокирует всех (fail-closed)', async () => {
            const ctx = makeCtxWithIp('8.8.8.8');
            const next = makeNext();
            await ipFilter({ whitelist: ['192.0.2.0/33'], deniedText: 'No' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('No');
        });

        it('пустой whitelist блокирует всех: это настроенный фильтр, а не его отсутствие', async () => {
            const ctx = makeCtxWithIp('8.8.8.8');
            const next = makeNext();
            await ipFilter({ whitelist: [], deniedText: 'No' })(ctx as never, next.fn);
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('No');
        });

        it('whitelist из пустой строки блокирует всех', async () => {
            const ctx = makeCtxWithIp('8.8.8.8');
            const next = makeNext();
            await ipFilter({ whitelist: [''], deniedText: 'No' })(ctx as never, next.fn);
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('No');
        });

        it('без whitelist фильтр не включается', async () => {
            const ctx = makeCtxWithIp('8.8.8.8');
            const next = makeNext();
            await ipFilter({})(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('blacklist: блокирует IP из списка', async () => {
            const ctx = makeCtxWithIp('1.2.3.4');
            const next = makeNext();
            await ipFilter({ blacklist: ['1.2.3.4'], deniedText: 'Blocked' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Blocked');
        });

        it('blacklist: пропускает IP не из списка', async () => {
            const ctx = makeCtxWithIp('1.2.3.5');
            const next = makeNext();
            await ipFilter({ blacklist: ['1.2.3.4'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('IPv6-mapped нормализуется к IPv4', async () => {
            const ctx = makeCtxWithIp('::ffff:192.168.1.10');
            const next = makeNext();
            await ipFilter({ whitelist: ['192.168.1.0/24'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('без IP клиента запрос по умолчанию пропускается', async () => {
            const ctx = makeCtxWithIp(null);
            const next = makeNext();
            await ipFilter({ whitelist: ['192.168.1.0/24'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('rejectWithoutIp: запрос без IP клиента отклоняется', async () => {
            const ctx = makeCtxWithIp(null);
            const next = makeNext();
            await ipFilter({
                whitelist: ['192.168.1.0/24'],
                deniedText: 'No ip',
                rejectWithoutIp: true,
            })(ctx as never, next.fn);
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('No ip');
        });

        it('0.0.0.0/0 в whitelist разрешает любой IP', async () => {
            const ctx = makeCtxWithIp('8.8.8.8');
            const next = makeNext();
            await ipFilter({ whitelist: ['0.0.0.0/0'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it.each([
            ['128.0.0.0/1', '127.255.255.255', false],
            ['128.0.0.0/1', '128.0.0.0', true],
            ['255.255.255.255/32', '255.255.255.255', true],
            ['255.255.255.255/32', '255.255.255.254', false],
            ['192.0.2.0/24', ' 192.000.002.003 ', true],
            ['192.0.2.0/24', '192.0.2.0030', false],
            ['192.0.2.0/24', '::FFFF:c000:0201', true],
            ['192.0.2.0/24', '::192.0.2.1', true],
            ['0.0.0.0/0', '::1', false],
        ])('разбирает границы CIDR %s для клиента %s', async (network, address, allowed) => {
            const ctx = makeCtxWithIp(address);
            const next = makeNext();
            await ipFilter({ whitelist: [network, '2001:db8::/32'] })(ctx as never, next.fn);
            expect(next.called).toBe(allowed);
        });

        it('без clientIp middleware пропускает (полезно для тестов через Bot.run)', async () => {
            const ctx = makeCtxWithIp(null);
            const next = makeNext();
            await ipFilter({ blacklist: ['*'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('без clientIp предупреждает о пропуске без фильтрации (и только один раз)', async () => {
            const appContext = new AppContext();
            const warnSpy = jest.fn();
            appContext.setLogger({ log: () => {}, error: () => {}, warn: warnSpy });
            const ctx = new BaseBotController(appContext);
            const middleware = ipFilter({ whitelist: ['10.0.0.1'] });
            const next = makeNext();

            await middleware(ctx as never, next.fn);
            await middleware(ctx as never, next.fn);

            expect(next.called).toBe(true);
            // Fail-open по построению (тесты/консоль), но он не должен быть тихим:
            // предупреждение выводится, причём один раз на инстанс middleware.
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(String(warnSpy.mock.calls[0][0])).toContain('без IP клиента');
        });

        it('IPv6: whitelist с точным адресом ::1 пропускает ::1', async () => {
            const ctx = makeCtxWithIp('::1');
            const next = makeNext();
            await ipFilter({ whitelist: ['::1'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('IPv6: whitelist с префиксом 2001:db8::/32 пропускает адрес из префикса', async () => {
            const ctx = makeCtxWithIp('2001:db8::1');
            const next = makeNext();
            await ipFilter({ whitelist: ['2001:db8::/32'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('IPv6: whitelist с префиксом 2001:db8::/32 блокирует чужой IPv6', async () => {
            const ctx = makeCtxWithIp('2001:db9::1');
            const next = makeNext();
            await ipFilter({ whitelist: ['2001:db8::/32'], deniedText: 'No' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('No');
        });

        it('IPv6: blacklist с префиксом блокирует адрес из префикса', async () => {
            const ctx = makeCtxWithIp('2001:db8::dead');
            const next = makeNext();
            await ipFilter({ blacklist: ['2001:db8::/32'], deniedText: 'Blocked' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Blocked');
        });

        it('IPv6-клиент под IPv4-правило whitelist не попадает (задокументированный fail-closed)', async () => {
            const ctx = makeCtxWithIp('::1');
            const next = makeNext();
            await ipFilter({ whitelist: ['192.168.1.0/24'] })(ctx as never, next.fn);
            expect(next.called).toBe(false);
        });

        it('IPv6-клиент под IPv4-правило blacklist не попадает (задокументированный fail-open)', async () => {
            const ctx = makeCtxWithIp('::1');
            const next = makeNext();
            await ipFilter({ blacklist: ['1.2.3.4'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('IPv6-mapped в hex-форме ::ffff:102:304 приводится к IPv4', async () => {
            const ctx = makeCtxWithIp('::ffff:102:304'); // = 1.2.3.4
            const next = makeNext();
            await ipFilter({ blacklist: ['1.2.3.4'], deniedText: 'Blocked' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Blocked');
        });

        it.each(['::10.1.2.3', '::a01:203'])(
            'IPv4-compatible %s проверяется по IPv4',
            async (ip) => {
                const ctx = makeCtxWithIp(ip);
                const next = makeNext();
                await ipFilter({ blacklist: ['10.0.0.0/8'], deniedText: 'Blocked' })(
                    ctx as never,
                    next.fn,
                );
                expect(next.called).toBe(false);
                expect(ctx.text).toBe('Blocked');
            },
        );

        it('применяет существующее IPv6 CIDR к адресу с IPv4-хвостом', async () => {
            const ctx = makeCtxWithIp('::192.0.2.42');
            const next = makeNext();
            await ipFilter({ blacklist: ['::192.0.2.0/120'], deniedText: 'Blocked' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Blocked');
        });

        it('IPv4-mapped ::ffff:10.1.2.3 блокируется IPv4-правилом', async () => {
            const ctx = makeCtxWithIp('::ffff:10.1.2.3');
            const next = makeNext();
            await ipFilter({ blacklist: ['10.0.0.0/8'], deniedText: 'Blocked' })(
                ctx as never,
                next.fn,
            );
            expect(next.called).toBe(false);
            expect(ctx.text).toBe('Blocked');
        });

        it.each([
            ['::ffff:127.0.0.0/104', '::ffff:127.0.0.5', false],
            ['::ffff:127.0.0.0/104', '127.1.2.3', false],
            ['::ffff:7f00:0/104', '128.0.0.1', true],
            ['::FFFF:7f00:0/104', '127.0.0.5', false],
            ['::ffff:127.0.0.0/8', '127.0.0.5', false],
            ['::ffff:0.0.0.0/96', '192.0.2.1', false],
            ['::ffff:127.0.0.1/128', '127.0.0.1', false],
            ['::ffff:127.0.0.1/128', '127.0.0.2', true],
            ['::ffff:127.0.0.1/128', '::1', true],
        ])('blacklist mapped CIDR %s для клиента %s', async (cidr, ip, allowed) => {
            const ctx = makeCtxWithIp(ip);
            const next = makeNext();
            await ipFilter({ blacklist: [cidr] })(ctx as never, next.fn);
            expect(next.called).toBe(allowed);
        });

        it('whitelist mapped CIDR /104 разрешает ровно соответствующую IPv4 сеть', async () => {
            const mw = ipFilter({ whitelist: ['::ffff:127.0.0.0/104'] });
            const inside = makeNext();
            await mw(makeCtxWithIp('127.0.0.5'), inside.fn);
            expect(inside.called).toBe(true);
            const outside = makeNext();
            await mw(makeCtxWithIp('128.0.0.5'), outside.fn);
            expect(outside.called).toBe(false);
        });

        it.each([
            '::ffff:127.0.0.0/33',
            '::ffff:127.0.0.0/95',
            '::ffff:127.0.0.0/129',
            '::ffff:127.0.0.0/abc',
        ])('предупреждает один раз о недопустимом mapped CIDR %s', async (cidr) => {
            const ctx = makeCtxWithIp('192.0.2.1');
            const warn = jest.fn();
            ctx.appContext.setLogger({ log: () => {}, error: () => {}, warn });
            const mw = ipFilter({ blacklist: [cidr, '10.0.0.0/8'] });
            for (let i = 0; i < 2; i++) {
                const next = makeNext();
                await mw(ctx, next.fn);
                expect(next.called).toBe(true);
            }
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0]?.[0]).toContain('IPv4-mapped');
        });

        it('обычный IPv6 с dotted-tail не приводится к IPv4', async () => {
            const ctx = makeCtxWithIp('64:ff9b::10.1.2.3');
            const next = makeNext();
            await ipFilter({ blacklist: ['10.0.0.0/8'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it.each(['::1', '::0.0.0.1'])('IPv6 loopback %s проходит whitelist ::1', async (ip) => {
            const ctx = makeCtxWithIp(ip);
            const next = makeNext();
            await ipFilter({ whitelist: ['::1'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });

        it('IPv4-адрес выше 127.255.x.x корректно сравнивается по маске', async () => {
            const ctx = makeCtxWithIp('200.100.50.25');
            const next = makeNext();
            await ipFilter({ whitelist: ['200.100.50.0/24'] })(ctx as never, next.fn);
            expect(next.called).toBe(true);
        });
    });
});

// Хелпер, чтобы не поднимать лишний cast: BotController сам по себе — ctx
function ctrlOrCtx(ctx: BotController): BotController {
    return ctx;
}
