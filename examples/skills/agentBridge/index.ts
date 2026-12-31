import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { type Bot, type THttpClient } from 'umbot';
import { replayConversation, type IReplayResult, type IReplayStep } from 'umbot/test';
import type { ILlmProvider, ILlmTool } from 'umbot/extPlugins';
import { connectAgent, demoProvider, noMemory, serviceStatus } from './agent';
import { createAgentBot } from './app';

const credentials = {
    telegramToken: '1:offline-fixture',
    telegramWebhookSecret: 'offline-secret',
    viberToken: 'offline-viber-fixture',
};
const quiet = { log: (): void => {}, warn: (): void => {}, error: (): void => {} };
const statusText = 'Demo status: {"service":"checkout","status":"operational"}';
const question = 'what did I ask you to remember?';
const errorText = 'The assistant is unavailable. Please try again.';

type Platform = 'telegram' | 'viber';

function makeBot(provider: ILlmProvider, tools: readonly ILlmTool[] = [], timeoutMs = 4000): Bot {
    const bot = createAgentBot({ ...credentials, provider, tools, timeoutMs });
    bot.setLogger(quiet);
    // Fail closed even if an outgoing request escaped the replay capture.
    bot.getAppContext().httpClient = async () => {
        throw new Error('Unexpected non-mocked platform request.');
    };
    return bot;
}

/** Native, signed webhook fixtures; IDs and tokens are fictional. */
function step(platform: Platform, userId: number, id: number, text: string): IReplayStep {
    const timestamp = 1_800_000_000_000 + id;
    if (platform === 'telegram') {
        return {
            name: `${platform} / ${userId}: ${text}`,
            body: JSON.stringify({
                update_id: id,
                message: {
                    message_id: id,
                    from: { id: userId, is_bot: false, first_name: 'Demo' },
                    chat: { id: userId, type: 'private' },
                    date: Math.floor(timestamp / 1000),
                    text,
                },
            }),
            headers: { 'x-telegram-bot-api-secret-token': credentials.telegramWebhookSecret },
        };
    }
    const body = JSON.stringify({
        event: 'message',
        timestamp,
        message_token: id,
        sender: { id: String(userId), name: 'Demo', api_version: 8 },
        message: { type: 'text', text },
    });
    return {
        name: `${platform} / ${userId}: ${text}`,
        body,
        headers: {
            'x-viber-content-signature': createHmac('sha256', credentials.viberToken)
                .update(body)
                .digest('hex'),
        },
    };
}

/** Platform-shaped success responses; this transport never uses fetch. */
const mockApi: THttpClient = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/sendMessage')) {
        return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (url.hostname === 'chatapi.viber.com' && url.pathname.endsWith('/send_message')) {
        return Response.json({ status: 0, status_message: 'ok', message_token: 1 });
    }
    throw new Error('Unexpected platform API operation.');
};

function checkReply(
    result: IReplayResult,
    platform: Platform,
    userId: number,
    expected: string,
): void {
    assert.equal(result.response.statusCode, 200);
    assert.equal(result.outgoing.length, 1, result.name);
    const request = result.outgoing[0];
    const url = new URL(request.url);
    assert.equal(request.method, 'POST');
    assert.equal(url.hostname, platform === 'telegram' ? 'api.telegram.org' : 'chatapi.viber.com');
    assert.ok(url.pathname.endsWith(platform === 'telegram' ? '/sendMessage' : '/send_message'));
    assert.equal(typeof request.body, 'string');
    if (typeof request.body !== 'string') {
        throw new Error('Expected a JSON request body.');
    }
    const body: { text?: unknown; chat_id?: unknown; receiver?: unknown } = JSON.parse(
        request.body,
    );
    assert.equal(body.text, expected, result.name);
    assert.equal(String(platform === 'telegram' ? body.chat_id : body.receiver), String(userId));
    console.log(`${result.name} -> ${String(body.text)}`);
}

async function smoke(): Promise<void> {
    const bot = makeBot(demoProvider, [serviceStatus]);
    const scenario = [
        { platform: 'telegram', userId: 42, input: 'service status', expected: statusText },
        { platform: 'viber', userId: 42, input: 'service status', expected: statusText },
        { platform: 'telegram', userId: 42, input: 'remember blue', expected: 'Noted.' },
        {
            platform: 'telegram',
            userId: 42,
            input: question,
            expected: 'You asked me to remember: blue.',
        },
        { platform: 'viber', userId: 42, input: question, expected: noMemory },
        { platform: 'telegram', userId: 7, input: question, expected: noMemory },
        { platform: 'viber', userId: 42, input: 'remember green', expected: 'Noted.' },
        {
            platform: 'viber',
            userId: 42,
            input: question,
            expected: 'You asked me to remember: green.',
        },
        {
            platform: 'telegram',
            userId: 42,
            input: question,
            expected: 'You asked me to remember: blue.',
        },
    ] as const;
    try {
        const results = await replayConversation(
            bot,
            scenario.map((turn, index) => step(turn.platform, turn.userId, index + 1, turn.input)),
            { httpClient: mockApi },
        );
        results.forEach((result, index) => {
            const { platform, userId, expected } = scenario[index];
            checkReply(result, platform, userId, expected);
        });
    } finally {
        await bot.close();
    }
}

async function connectedAgent(): Promise<void> {
    // A real application would supply its own run function in this exact slot.
    const provider = connectAgent(async ({ messages, signal }) => {
        signal.throwIfAborted();
        return `Connected agent: ${messages.at(-1)?.content}`;
    });
    const bot = makeBot(provider);
    try {
        const results = await replayConversation(
            bot,
            [step('telegram', 42, 1, 'Hello'), step('viber', 42, 2, 'Hello')],
            { httpClient: mockApi },
        );
        checkReply(results[0], 'telegram', 42, 'Connected agent: Hello');
        checkReply(results[1], 'viber', 42, 'Connected agent: Hello');
    } finally {
        await bot.close();
    }
}

async function serialTurns(): Promise<void> {
    let active = 0;
    let peak = 0;
    const seen: string[][] = [];
    const provider = connectAgent(async ({ messages, signal }) => {
        active++;
        peak = Math.max(peak, active);
        seen.push(
            messages.filter((message) => message.role === 'user').map((message) => message.content),
        );
        try {
            await delay(25, undefined, { signal });
            return 'Ready.';
        } finally {
            active--;
        }
    });
    const bot = makeBot(provider);
    bot.getAppContext().httpClient = mockApi;
    try {
        const first = step('telegram', 42, 1, 'First');
        const second = step('telegram', 42, 2, 'Second');
        const responses = await Promise.all([
            bot.webhookEvent(first.body, first.headers),
            bot.webhookEvent(second.body, second.headers),
        ]);
        assert.ok(responses.every((response) => response.statusCode === 200));
        assert.equal(peak, 1, 'turns in one conversation must not overlap');
        assert.deepEqual(seen, [['First'], ['First', 'Second']]);
    } finally {
        await bot.close();
    }
}

async function timeout(): Promise<void> {
    let abortCount = 0;
    const provider = connectAgent(async ({ signal }) => {
        try {
            await delay(5000, undefined, { signal });
            return 'Unexpected late response.';
        } finally {
            if (signal.aborted) {
                abortCount++;
            }
        }
    });
    const bot = makeBot(provider, [], 100);
    try {
        const results = await replayConversation(
            bot,
            [step('telegram', 42, 1, 'Slow reply'), step('viber', 42, 2, 'Slow reply')],
            { httpClient: mockApi },
        );
        checkReply(results[0], 'telegram', 42, errorText);
        checkReply(results[1], 'viber', 42, errorText);
        assert.equal(
            abortCount,
            2,
            'the existing agent must receive cancellation on both platforms',
        );
    } finally {
        await bot.close();
    }
}

async function main(): Promise<void> {
    await smoke();
    await connectedAgent();
    await serialTurns();
    await timeout();
    console.log(
        'PASS: two adapters, read-only tool, isolated history, existing agent, serial turns and timeout.',
    );
}

void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
