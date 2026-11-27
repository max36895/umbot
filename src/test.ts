/**
 * Модуль для локального тестирования голосовых навыков и чат-ботов.
 *
 * Позволяет проверить все сценарии работы приложения без публикации на платформах.
 * Классы модуля дают возможность эмулировать запросы, анализировать ответы,
 * а также выводить дополнительную информацию: полный ответ платформы, замер времени выполнения команды и др.
 *
 * Также экспортирует conformance kit для адаптеров платформ: повторяемый
 * offline-набор сценариев, который автор адаптера прогоняет против своего
 * адаптера без патча ядра и без сети (см. `runAdapterConformance`).
 *
 * @author Maxim-M <maximco36895@yandex.ru>
 * @packageDocumentation
 * @module test
 */
export { BotTest } from './core/BotTest';
export { replayConversation } from './core/ConversationReplay';
export type { IReplayOptions, IReplayResult, IReplayStep } from './core/ConversationReplay';
export type {
    TUserBotConfigCb,
    IBotTestParams,
    IBotTestDetails,
    IBotTestOutgoingDetails,
    IBotTestOutgoingRequest,
    ISimulateOptions,
} from './core/BotTest';
export { runAdapterConformance } from './core/AdapterConformanceKit';
export type {
    IAdapterCapabilities,
    IAdapterConformanceFixtures,
    IAdapterConformanceSuite,
    IConformanceReport,
    IConformanceRequest,
    TConformanceScenario,
} from './core/AdapterConformanceKit';
