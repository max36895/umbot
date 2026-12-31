import type { ILlmProvider, ILlmRequest, ILlmTool } from 'umbot/extPlugins';

/** The existing agent owns its tools and receives the conversation from Umbot. */
type AgentRunner = (
    request: Pick<ILlmRequest, 'messages' | 'signal' | 'maxOutputTokens'>,
) => Promise<string>;

/**
 * Connect an existing text-producing agent without running a second tool loop.
 * The runner must honor signal, and should use the supplied history rather than shared global state.
 */
export function connectAgent(run: AgentRunner): ILlmProvider {
    return {
        async complete({ messages, signal, maxOutputTokens }) {
            return { text: await run({ messages, signal, maxOutputTokens }) };
        },
    };
}

/** A read-only tool backed by fictional data. No external service or account is needed. */
export const serviceStatus: ILlmTool = {
    name: 'service_status',
    description: 'Read the status of the fictional demo checkout service.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => ({ service: 'checkout', status: 'operational' }),
};

export const greeting =
    'Try "service status", "remember blue", or "what did I ask you to remember?".';
export const noMemory = 'You have not asked me to remember anything in this conversation.';

/**
 * A deterministic stand-in for a tool-calling model.
 * Umbot executes the requested tool and feeds its result back to this provider.
 */
export const demoProvider: ILlmProvider = {
    async complete({ messages, tools, signal }) {
        signal.throwIfAborted();
        const last = messages.at(-1);
        if (last?.role === 'tool') {
            return { text: `Demo status: ${last.content}` };
        }
        const userMessages = messages.filter((message) => message.role === 'user');
        const input = userMessages.at(-1)?.content.trim() ?? '';
        if (
            input.toLowerCase() === 'service status' &&
            tools?.some((tool) => tool.name === serviceStatus.name)
        ) {
            return {
                text: '',
                toolCalls: [{ id: 'status-1', name: serviceStatus.name, arguments: {} }],
            };
        }
        if (/^remember .+/iu.test(input)) {
            return { text: 'Noted.' };
        }
        if (input.toLowerCase() === 'what did i ask you to remember?') {
            const previous = userMessages.findLast((message) =>
                /^remember .+/iu.test(message.content),
            );
            return {
                text: previous
                    ? `You asked me to remember: ${previous.content.slice('remember '.length)}.`
                    : noMemory,
            };
        }
        return { text: greeting };
    },
};
