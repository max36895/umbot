import type { BotController } from '../../controller/BotController';
import type { TBeforeCommandCb } from '../interfaces/ICommandGuard';
import { isPromise } from '../../utils/isPromise';

interface IEntry {
    readonly handler: TBeforeCommandCb;
    readonly platform: string | undefined;
}

/** Реестр проверок запуска команды. @internal */
export class CommandGuards {
    #entries: readonly IEntry[] = [];

    get size(): number {
        return this.#entries.length;
    }

    /** Подписка меняет массив только при настройке; запрос читает готовый снимок. */
    add(handler: TBeforeCommandCb, platform?: string): () => void {
        const entry: IEntry = { handler, platform };
        this.#entries = [...this.#entries, entry];
        let active = true;
        return () => {
            if (!active) {
                return;
            }
            active = false;
            this.#entries = this.#entries.filter((item) => item !== entry);
        };
    }

    /** Состав проверок фиксируется до первого асинхронного ожидания. */
    run(controller: BotController, commandName: string): boolean | Promise<boolean> {
        controller.appContext.resetCommandBlocked(controller);
        return this.#runFrom(this.#entries, controller, commandName, 0);
    }

    #runFrom(
        entries: readonly IEntry[],
        controller: BotController,
        commandName: string,
        from: number,
    ): boolean | Promise<boolean> {
        for (let i = from; i < entries.length; i++) {
            const entry = entries[i]!;
            if (entry.platform !== undefined && entry.platform !== controller.appType) {
                continue;
            }
            let result: boolean | Promise<boolean>;
            try {
                result = entry.handler(controller, commandName);
            } catch (error) {
                return this.#onError(controller, commandName, error);
            }
            if (isPromise(result)) {
                return result.then(
                    (allowed) =>
                        this.#accept(controller, allowed)
                            ? this.#runFrom(entries, controller, commandName, i + 1)
                            : false,
                    (error: unknown) => this.#onError(controller, commandName, error),
                );
            }
            if (!this.#accept(controller, result)) {
                return false;
            }
        }
        return true;
    }

    #accept(controller: BotController, allowed: unknown): boolean {
        if (allowed === true) {
            return true;
        }
        controller.appContext.markCommandBlocked(controller);
        if (!controller.text) {
            controller.text = 'Команда недоступна.';
        }
        return false;
    }

    #onError(controller: BotController, commandName: string, error: unknown): false {
        controller.appContext.markCommandBlocked(controller);
        if (!controller.text) {
            controller.text = 'Не удалось проверить возможность выполнения команды.';
        }
        try {
            controller.appContext.logError('beforeCommand: ошибка проверки команды.', {
                commandName,
                error,
            });
        } catch {
            // Ошибка пользовательского логгера не должна разрешать запуск или срывать ответ.
        }
        return false;
    }
}
