/**
 * `getSentMessageRef`: адаптер уточняет фактический адрес доставки (Slack-style
 * DM: `sendTo({ userId })` открывает канал `D…`). Ядро сливает уточнение с
 * адресом `sendTo()` и возвращает ссылку, по которой работает `editMessage`.
 */
import { Bot, BotController, IMessageDestination, IMessageRef } from '../../src';
import { BasePlatformAdapter, TEventType } from '../../src/plugins';

interface IChannelQuery {
    userId?: string;
}

class ChannelAdapter extends BasePlatformAdapter<IChannelQuery> {
    platformName = 'channel';
    isVoice = false;
    supportedEvents: readonly TEventType[] = ['message'];

    #refCalls = 0;
    seenRef: IMessageRef | null = null;

    isPlatformOnQuery(query: IChannelQuery): boolean {
        return query?.userId !== undefined;
    }

    setQueryData(query: IChannelQuery, controller: BotController): boolean {
        controller.userId = query.userId ?? '';
        controller.userCommand = '';
        controller.messageId = 0;
        return true;
    }

    getContent(controller: BotController): string {
        // Ответ API: фактический канал и id сообщения.
        this.checkSendResult(controller, { message_id: 55, channel: 'D-1' });
        return 'ok';
    }

    getSentMessageRef(
        result: unknown,
        destination: IMessageDestination,
    ): Partial<IMessageRef> | null {
        this.#refCalls += 1;
        const response = result as { message_id?: number; channel?: string } | null;
        if (response?.message_id === undefined || response.channel === undefined) {
            return null;
        }
        return {
            messageId: response.message_id,
            chatId: response.channel,
            ...(destination.threadId !== undefined ? { threadId: destination.threadId } : {}),
        };
    }

    async editMessage(ref: IMessageRef): Promise<IMessageRef | null> {
        this.seenRef = ref;
        return ref;
    }

    refCalls(): number {
        return this.#refCalls;
    }
}

function makeBot(): { bot: Bot; adapter: ChannelAdapter } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    const adapter = new ChannelAdapter();
    bot.use(adapter);
    return { bot, adapter };
}

describe('getSentMessageRef: фактический адрес доставки', () => {
    it('sendTo({ userId }) возвращает ref с каналом из ответа API', async () => {
        const { bot, adapter } = makeBot();
        try {
            const ref = await bot.sendTo({ platform: 'channel', userId: 'U1' }, 'Привет');
            expect(ref).toEqual({
                platform: 'channel',
                userId: 'U1',
                messageId: 55,
                chatId: 'D-1',
            });
            expect(adapter.refCalls()).toBe(1);
            await bot.editMessage(ref!, 'Новый текст');
            expect(adapter.seenRef).toMatchObject({ chatId: 'D-1', messageId: 55 });
        } finally {
            await bot.close();
        }
    });

    it('фактический chatId главнее адреса назначения, тема адреса сохраняется', async () => {
        const { bot } = makeBot();
        try {
            const ref = await bot.sendTo(
                { platform: 'channel', chatId: 'C1', threadId: 7 },
                'В тему',
            );
            expect(ref).toMatchObject({ chatId: 'D-1', threadId: 7, messageId: 55 });
        } finally {
            await bot.close();
        }
    });

    it('обычный ответ на вебхук не вызывает уточнение адреса', async () => {
        const { bot, adapter } = makeBot();
        try {
            await expect(bot.run('channel', JSON.stringify({ userId: 'U1' }))).resolves.toBe('ok');
            expect(adapter.refCalls()).toBe(0);
        } finally {
            await bot.close();
        }
    });
});
