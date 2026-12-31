/**
 * Ядро фреймворка - основные компоненты для работы приложения с различными платформами.
 *
 * Модуль содержит:
 * - Интерфейсы для определения контрактов компонентов
 * - Основной класс приложения для обработки запросов
 * - Контекст приложения, в котором хранится вся настройка
 */
export type {
    IAckEarly,
    IAddFormField,
    IAddFormOptions,
    IBotResponse,
    IBotResponseState,
    IBroadcastOptions,
    IBroadcastResult,
    IButtonAction,
    ICardInfo,
    IDatabaseAdapter,
    IDatabaseInfo,
    IDbResult,
    IIngressAck,
    IIngressRequest,
    IIngressResult,
    IMenu,
    IMenuButton,
    IMenuOptions,
    IMenuScreen,
    IMessageDestination,
    IMessageRef,
    IPlatform,
    IPlatformAdapter,
    IPlatformOperationOutcome,
    IPlugin,
    IPluginFn,
    IPollingOptions,
    ISendButton,
    ISendMessage,
    ISendToOptions,
    ISoundInfo,
    ISplitDeliveryResult,
    ITurnConcurrency,
    IWebhookRefusal,
    TActionData,
    TBotAuth,
    TBotContent,
    TBotResponseCb,
    TButtonProcessing,
    TCardProcessing,
    TCommandGroupMode,
    TFormContext,
    TFormParseResult,
    TPlugin,
    TPluginFnResult,
    TRunResult,
    TSoundProcessing,
    TTurnConcurrencyMode,
    TValidateCb,
    TFormValidatorName,
    TParseCb,
} from './interfaces/IBot';
export type { ILogger, TLoggerCb } from './interfaces/ILogger';
export type { TBeforeCommandCb } from './interfaces/ICommandGuard';
export type {
    IAfterHandlerContext,
    IAfterResponseContext,
    IAfterSaveContext,
    IBeforeTurnContext,
    ITurnHookContextBase,
    ITurnHooks,
    TTurnHookContext,
    TTurnOutcome,
    TTurnStage,
} from './interfaces/ITurnHooks';
export { EMetric } from './interfaces/IAppContext';
export type {
    AnyPluginData,
    IAppConfig,
    IAppDB,
    IAppIntent,
    IAppParam,
    IAppPlugin,
    IAppPluginFn,
    INluProviderContext,
    IDir,
    ITokenPlatform,
    TAppMode,
    TAppPlugin,
    TAppPluginData,
    TAppType,
    THttpClient,
} from './interfaces/IAppContext';
export type {
    ICoordinationProviders,
    IDeliveryDedup,
    IDeliveryHandle,
    IDeliveryResponse,
    IDuplicateDelivery,
    ITurnQueue,
    ITurnQueueContext,
    TDeliveryAcceptance,
    TTurnTask,
} from './interfaces/ICoordination';
export { Bot } from './Bot';
export type {
    IWebhookEventOptions,
    IWebhookEventResult,
    MiddlewareFn,
    MiddlewareNext,
    TBotControllerClass,
    TPlatformResolver,
} from './Bot';
export { AppContext, T_AUTO } from './AppContext';
export {
    FALLBACK_COMMAND,
    HELP_INTENT_NAME,
    HELP_INTENT_SLOTS,
    WELCOME_INTENT_NAME,
    WELCOME_INTENT_SLOTS,
} from './constants';
export { ALL_EVENT_TYPES, isEventType } from './events';
export type { IEventTypeRegistry, TEventType, TStandardEventType } from './events';
export {
    CommandReg,
    type ICommandParam,
    type IDangerRegex,
    type TCommandResolver,
    type TSlots,
    type IStepParam,
    type IEventParam,
    type IGroupData,
} from './utils/CommandReg';
export {
    MemorySessionStorage,
    MEMORY_SESSION_MAX_SIZE,
    MEMORY_SESSION_TTL,
    type IMemorySessionConfig,
} from './utils/MemorySessionStorage';
export { createPlugin } from './plugin';
export { BotBadRequestError, BotUnsupportedError, BotPlatformError } from './utils/errors';
export type { IBotPlatformErrorOptions, TBotPlatformErrorKind } from './utils/errors';
export { StreamingReply } from './utils/StreamingReply';
export type { IStreamingReplyOptions } from './utils/StreamingReply';

export type {
    IDiagnosticsConfig,
    IRequestDiagnostics,
    IErrorReport,
    ISlowReport,
    ISafeDiagnosticEvent,
    TDiagnosticEventName,
    TDiagnosticStage,
    TDiagnosticOutcome,
    TDiagnosticErrorKind,
} from './utils/diagnostics/types';
