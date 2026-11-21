/**
 * Модуль содержащий класс для отправки запросов
 */
export type { IRequestSend } from './interfaces/IRequest';
// Базовый класс для HTTP-запросов
export { Request } from './request/Request';
// Нормализация отказов API платформ в типизированные ошибки
export { platformErrorFromRequest } from './request/PlatformError';
export type { IPlatformErrorOptions } from './request/PlatformError';
