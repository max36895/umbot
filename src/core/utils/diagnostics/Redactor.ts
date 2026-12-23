import { getCrypto } from '../../../utils/lazyModule';
import type { IDiagnosticsConfig } from './types';

const CONTROL_CHARS = /\p{Cc}/gu;
const escapeControl = (char: string): string =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;

/** Проекция ограниченных диагностических строк; произвольные объекты не обходятся. @internal */
export class Redactor {
    readonly #mask: (text: string) => string;
    constructor(mask: (text: string) => string) {
        this.#mask = mask;
    }

    text(value: string): string {
        return this.#mask(value)
            .slice(0, 2048)
            .replace(CONTROL_CHARS, escapeControl)
            .slice(0, 2048);
    }

    identifier(
        value: string | number | null | undefined,
        config: IDiagnosticsConfig,
        platform: string | null,
    ): string | undefined {
        if (value === undefined || value === null || config.identifiers === 'off') {
            return undefined;
        }
        if (config.identifiers !== 'hash') {
            return this.text(String(value));
        }
        const salt = config.hashSalt;
        if (!salt || Buffer.byteLength(salt) < 32) {
            return undefined;
        }
        return (
            'h1_' +
            getCrypto()
                .createHmac('sha256', salt)
                .update(JSON.stringify([platform, String(value)]))
                .digest('base64url')
                .slice(0, 16)
        );
    }

    error(
        error: unknown,
        config: IDiagnosticsConfig,
    ): Readonly<{ name: string; message: string; stack?: string }> {
        try {
            if (!(error instanceof Error) || config.errorMessages === 'kind-only') {
                return Object.freeze({ name: 'Error', message: 'Ошибка операции' });
            }
            const stack = error.stack;
            return Object.freeze({
                name: this.text(error.name),
                message: this.text(error.message),
                ...(stack ? { stack: this.text(stack) } : {}),
            });
        } catch {
            return Object.freeze({ name: 'Error', message: '[unserializable]' });
        }
    }
}
