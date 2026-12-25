/**
 * Этап 3: публичные типы и функции для TS-потребителя. Кадр проверяет
 * компилятором, что `bot.onTurn` с типизированными стадиями, async-контекст
 * NLU (`INluProviderContext`) и вся точка входа `umbot/extPlugins`
 * (история сообщений, LLM-коннектор, `MESSAGE_HISTORY_TABLE`, `LlmError`)
 * доступны из деклараций dist — как это видел бы внешний проект.
 */
import { resolve } from 'node:path';
import { expectProjectToTypeCheck } from '../helpers/typecheck';

describe('Этап 3: публичный API для TS-потребителя (compile fixture)', () => {
    it('onTurn, INluProviderContext и umbot/extPlugins компилируются из dist', () => {
        expectProjectToTypeCheck(resolve(__dirname, 'turnHooksApiFixture'));
    });
});
