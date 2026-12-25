/**
 * Внешний адаптер платформы не должен приводить контекст приложения.
 * `BasePlatform.appContext` типизирован каноническим `AppContext`, поэтому
 * `Request`, `BaseBotController` и хелперы принимают его напрямую, а
 * `eventHandlersOnly`/`getSentMessageRef` входят в публичный контракт.
 */
import { resolve } from 'node:path';
import { expectProjectToTypeCheck } from '../helpers/typecheck';

describe('Публичный контракт внешнего адаптера (compile fixture)', () => {
    it('appContext, eventHandlersOnly и getSentMessageRef компилируются без приведения типов', () => {
        expectProjectToTypeCheck(resolve(__dirname, 'customAdapterFixture'));
    });
});
