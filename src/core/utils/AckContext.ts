import type { IAckEarly } from '../interfaces/IBot';
import { clampTimerMs } from './promise';

/**
 * Запас до ack-дедлайна: подтверждение отправляется не по границе, а раньше —
 * время уходит на event loop, формирование и передачу ответа. Больше четверти
 * дедлайна запас не нужен.
 */
const ACK_SEND_MARGIN_MS = 500;

/**
 * Контекст раннего подтверждения одного запроса. `promise` резолвится
 * дескриптором `ackEarly`, когда пора подтверждать приём, и не резолвится вовсе,
 * если дедлайн прошёл без разрешения. В этом случае ответ отправляется
 * после завершения обработки.
 */
export interface IAckContext {
    promise: Promise<IAckEarly>;
    /** Адаптер сообщил дескриптор из `setQueryData` (`'now'` или `'deadline'`) */
    mark: (ack: IAckEarly) => void;
    /** Дескриптор был, но дедлайн истёк раньше него — подтверждение не отправлено */
    blocked: () => boolean;
    /** Останавливает дедлайн-таймер при завершении работы без ack */
    dispose: () => void;
}

/**
 * Контекст раннего подтверждения одного запроса (см. {@link IAckContext}).
 * Целевой момент отправки — дедлайн минус запас: у event loop, формирования
 * и передачи ответа должно остаться время до границы.
 * @param deadlineMs Абсолютный дедлайн или `null` — deadline-подтверждение невозможно
 * @param receiptMs Момент начала приёма запроса
 */
export function createAckContext(deadlineMs: number | null, receiptMs: number): IAckContext {
    let resolveAck!: (ack: IAckEarly) => void;
    let settled = false;
    const promise = new Promise<IAckEarly>((resolve) => {
        resolveAck = resolve;
    });
    let descriptor: IAckEarly | null = null;
    let targetReached = false;
    let deadlinePassed = false;
    let timer: NodeJS.Timeout | null = null;
    if (deadlineMs !== null) {
        // Запас — не больше четверти относительного срока дедлайна.
        const margin = Math.min(ACK_SEND_MARGIN_MS, (deadlineMs - receiptMs) / 4);
        const target = deadlineMs - margin;
        const delay = target - Date.now();
        if (delay <= 0) {
            targetReached = true;
            deadlinePassed = Date.now() >= deadlineMs;
        } else {
            timer = setTimeout(() => {
                timer = null;
                targetReached = true;
                deadlinePassed = Date.now() >= deadlineMs;
                // Разрешение 'deadline' уже помечено — подтверждаем в целевой момент.
                if (descriptor?.when === 'deadline' && !deadlinePassed && !settled) {
                    settled = true;
                    resolveAck(descriptor);
                }
            }, clampTimerMs(delay)).unref();
        }
    }
    return {
        promise,
        dispose: (): void => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },
        blocked: (): boolean =>
            descriptor !== null && !settled && deadlinePassed && deadlineMs !== null,
        mark: (ack: IAckEarly): void => {
            if (settled) {
                return;
            }
            descriptor = ack;
            if (deadlineMs === null) {
                // Дедлайн не задан: 'deadline'-разрешение нечем ограничить —
                // deadline-подтверждение невозможно, подтверждаем только 'now'.
                if (ack.when === 'now') {
                    settled = true;
                    resolveAck(ack);
                }
                return;
            }
            if (Date.now() >= deadlineMs) {
                // Дедлайн прошёл: успешное подтверждение ради таймера не
                // отправляется — оно гонится с решением платформы о повторе.
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                deadlinePassed = true;
                return;
            }
            if (ack.when === 'now') {
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                resolveAck(ack);
                return;
            }
            // 'deadline': целевой момент уже прошёл (в пределах дедлайна) —
            // подтверждаем немедленно; иначе таймер отправит в целевой момент.
            if (targetReached && timer === null) {
                settled = true;
                resolveAck(ack);
            }
        },
    };
}
