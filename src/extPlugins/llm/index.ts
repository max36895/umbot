/**
 * LLM-коннектор и контракты провайдера/инструментов.
 * @module extPlugins/llm
 * @group Дополнительные плагины
 */
export { createLlmConnector } from './LlmConnector';
export { LlmError } from './types';
export type {
    ILlmBudgetOptions,
    ILlmCompleteOptions,
    ILlmConnector,
    ILlmConnectorOptions,
    ILlmMessage,
    ILlmProvider,
    ILlmRequest,
    ILlmResponse,
    ILlmRetryOptions,
    ILlmTool,
    ILlmToolCall,
    ILlmToolContext,
    ILlmToolDefinition,
    ILlmUsage,
    TLlmErrorKind,
    TLlmRole,
} from './types';
