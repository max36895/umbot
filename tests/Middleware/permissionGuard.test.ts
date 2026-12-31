import { AppContext, Bot, BotController, IPlatformAdapter } from '../../src';
import { BaseBotController } from '../../src/controller';
import { permissionGuard, permissionMap } from '../../src/middleware';

/**
 * permissionGuard — scoped-политика прав. Отказ не выполняет обработчик,
 * workspace scope не теряется, ошибки резолверов — fail-closed, карта
 * permissionMap одинаково работает для текста команды и callback-кнопки.
 */
describe('permissionGuard middleware', () => {
    function makeCtx(fields: Partial<BaseBotController> = {}): BaseBotController {
        const appContext = new AppContext();
        appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        const ctx = new BaseBotController(appContext);
        return Object.assign(ctx, fields);
    }

    it('пропускает запрос, когда все требуемые разрешения выданы', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => ['stats:read', 'billing:read'],
            required: () => ['stats:read', 'billing:read'],
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(true);
        expect(ctx.text).toBe('');
    });

    it('одна строка required проверяется как одно разрешение', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => ['admin'],
            required: () => 'admin',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(true);
    });

    it('пустая строка required — не «нет требований», а проверка права с пустым именем', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => ['admin'],
            required: () => '',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(false);
        expect(ctx.text).toBe('Недостаточно прав.');
    });

    it('denied-запрос не выполняет обработчик и отвечает deniedText', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => ['stats:read'],
            required: () => ['stats:read', 'billing:write'],
            deniedText: 'Команда доступна не всем.',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(false);
        expect(ctx.text).toBe('Команда доступна не всем.');
    });

    it('workspace scope не теряется: разрешение другой области не считается', async () => {
        // Один пользователь с ролью admin в workspace A, но не в workspace B:
        // разрешение кодирует область в имени строки.
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => ['ws-a:admin'],
            required: () => 'ws-b:admin',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(false);
        expect(ctx.text).toBe('Недостаточно прав.');
    });

    it('ошибка getPermissions — fail-closed, обработчик не выполняется', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => {
                throw new Error('DB down');
            },
            required: () => 'admin',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(false);
        expect(ctx.text).toBe('Недостаточно прав.');
    });

    it('ошибка required — fail-closed, даже когда разрешений хватило бы', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => ['admin'],
            required: () => {
                throw new Error('broken map');
            },
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(false);
        expect(ctx.text).toBe('Недостаточно прав.');
    });

    it('getPermissions вернул не массив — fail-closed, а не TypeError в пайплайне', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: () => 'admin' as unknown as string[],
            required: () => 'admin',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(false);
        expect(ctx.text).toBe('Недостаточно прав.');
    });

    it('required вернул null — запрос не ограничен, резолвер прав не вызывается', async () => {
        const ctx = makeCtx();
        let called = false;
        let resolverCalled = false;
        await permissionGuard({
            getPermissions: () => {
                resolverCalled = true;
                return [];
            },
            required: () => null,
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(true);
        expect(resolverCalled).toBe(false);
    });

    it('guard без required ничего не ограничивает (opt-in по карте разрешений)', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({ getPermissions: () => [] })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(true);
    });

    it('async резолверы поддерживаются', async () => {
        const ctx = makeCtx();
        let called = false;
        await permissionGuard({
            getPermissions: async () => ['admin'],
            required: async () => 'admin',
        })(ctx, async () => {
            called = true;
        });
        expect(called).toBe(true);
    });

    describe('permissionMap', () => {
        function addCommands(appContext: AppContext): void {
            appContext.command.addCommand('stats', ['статистика'], () => {});
            // Действие callback-кнопки: addAction регистрирует слот = имени.
            appContext.command.addCommand('buy', ['buy'], () => {}, false, true);
        }

        it('выбранное имя берёт разрешение из карты', () => {
            const ctx = makeCtx();
            addCommands(ctx.appContext);
            ctx.userCommand = 'статистика';
            expect(permissionMap({ stats: 'stats:read' })(ctx, 'stats')).toBe('stats:read');
        });

        it('callback-payload приводится ядром к userCommand — то же правило работает', () => {
            const ctx = makeCtx();
            addCommands(ctx.appContext);
            // Ядро нормализует payload кнопки ('buy') в userCommand до middleware.
            ctx.userCommand = 'buy';
            expect(permissionMap({ buy: 'billing:write' })(ctx, 'buy')).toBe('billing:write');
        });

        it('ранняя проверка без выбранной команды запрещена', () => {
            const ctx = makeCtx();
            addCommands(ctx.appContext);
            ctx.userCommand = 'привет как дела';
            expect(() => permissionMap({ stats: 'stats:read' })(ctx)).toThrow('beforeCommand');
        });

        it('команда без записи в карте — не ограничена', () => {
            const ctx = makeCtx();
            addCommands(ctx.appContext);
            ctx.userCommand = 'статистика';
            expect(permissionMap({ stats: 'stats:read' })(ctx, 'stats')).toBe('stats:read');
            expect(permissionMap({ buy: 'billing:write' })(ctx, 'stats')).toBeNull();
        });

        /** Контекст с перехватом предупреждений: проверяется диагностика карты. */
        function ctxWithWarnings(): { ctx: BaseBotController; warnings: string[] } {
            const warnings: string[] = [];
            const appContext = new AppContext();
            appContext.setLogger({
                log: () => {},
                error: () => {},
                warn: (message) => warnings.push(String(message)),
            });
            const ctx = new BaseBotController(appContext);
            addCommands(appContext);
            return { ctx, warnings };
        }

        it('ключ-опечатка: предупреждение о правиле, которое не сработает', () => {
            const { ctx, warnings } = ctxWithWarnings();
            ctx.userCommand = 'статистика';

            expect(permissionMap({ statz: 'stats:read' })(ctx, 'stats')).toBeNull();
            expect(
                warnings.some((line) => line.includes('permissionMap') && line.includes('statz')),
            ).toBe(true);
        });

        it('команда по регулярке получает права по выбранному имени без предупреждений', () => {
            const { ctx, warnings } = ctxWithWarnings();
            ctx.appContext.command.addCommand('digits', [/^\d+$/], () => {});
            expect(permissionMap({ digits: 'digits:read' })(ctx, 'digits')).toBe('digits:read');
            expect(warnings).toEqual([]);
        });

        it('корректные ключи не дают предупреждений', () => {
            const { ctx, warnings } = ctxWithWarnings();
            ctx.userCommand = 'статистика';

            expect(permissionMap({ stats: 'stats:read', buy: 'billing:write' })(ctx, 'stats')).toBe(
                'stats:read',
            );
            expect(warnings).toEqual([]);
        });

        it('проверка карты выполняется один раз, а не на каждом запросе', () => {
            const { ctx, warnings } = ctxWithWarnings();
            const required = permissionMap({ statz: 'stats:read' });
            ctx.userCommand = 'статистика';

            required(ctx, 'stats');
            required(ctx, 'stats');
            required(ctx, 'stats');

            const mapWarnings = warnings.filter((line) => line.includes('permissionMap'));
            expect(mapWarnings).toHaveLength(1);
        });
    });

    it('отказ пишется в лог с недостающими разрешениями', async () => {
        const warnings: string[] = [];
        const appContext = new AppContext();
        appContext.setLogger({
            log: () => {},
            error: () => {},
            warn: (message) => warnings.push(String(message)),
        });
        const ctx = new BaseBotController(appContext);

        await permissionGuard({
            getPermissions: () => ['stats:read'],
            required: () => ['stats:read', 'billing:write'],
        })(ctx, async () => undefined);

        expect(warnings.some((line) => line.includes('permissionGuard'))).toBe(true);
    });

    it('ранняя карта командных прав запрещает запрос с диагностикой вместо обхода', async () => {
        const echo: IPlatformAdapter = {
            platformName: 'guard-flow',
            isVoice: false,
            limit: null,
            isPlatformOnQuery: (): boolean => true,
            setQueryData: (
                query: { text?: string; event?: string },
                controller: BotController,
            ): boolean => {
                controller.userId = 'u1';
                controller.chatId = 'c1';
                controller.userCommand = String(query.text ?? '');
                controller.originalUserCommand = String(query.text ?? '');
                controller.eventType = query.event === 'callback' ? 'callback' : 'message';
                return true;
            },
            getContent: (controller: BotController): string => controller.text || 'ok',
            getRatingContext: (): string => 'ok',
            updateTimeStart: (): void => undefined,
            getProcessingTime: (): number => 0,
            isLocalStorage: (): boolean => false,
            getLocalStorage: (): unknown => null,
            setLocalStorage: (): void => undefined,
            getQueryExample: (): Record<string, unknown> => ({}),
            send(): string {
                return 'ok';
            },
            // Регистрация через bot.use(): контекст приходит от ядра
            init(appContext: { platforms: Record<string, unknown> }): void {
                appContext.platforms['guard-flow'] = echo;
            },
        } as unknown as IPlatformAdapter;
        const bot = new Bot()
            .setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() })
            .use(echo)
            .use(
                permissionGuard({
                    getPermissions: () => [],
                    required: permissionMap({ buy: 'billing:write' }),
                    deniedText: 'Недостаточно прав.',
                }),
            )
            .addCommand('buy', ['buy'], () => {});

        // Текст команды
        const byText = await bot.run('guard-flow', '{"text":"buy","event":"message"}');
        // Callback-кнопка с payload 'buy' — ядро приводит его к тому же userCommand
        const byCallback = await bot.run('guard-flow', '{"text":"buy","event":"callback"}');

        expect(byText).toBe('Недостаточно прав.');
        expect(byCallback).toBe('Недостаточно прав.');
        expect(await bot.run('guard-flow', '{"text":"buy 5"}')).toBe('Недостаточно прав.');
        expect(await bot.run('guard-flow', '{"text":"пожалуйста buy"}')).toBe('Недостаточно прав.');
        await bot.close();
    });

    it('ctx не портится при пропуске: text остаётся пустым', async () => {
        const ctx = makeCtx();
        await permissionGuard({
            getPermissions: () => ['admin'],
            required: () => 'admin',
        })(ctx, async () => undefined);
        expect(ctx.text).toBe('');
    });
});
