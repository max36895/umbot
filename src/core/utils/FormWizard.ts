import type { AppContext } from '../AppContext';
import type { BotController } from '../../controller';
import type {
    IAddFormField,
    IAddFormOptions,
    TFormContext,
    TParseCb,
    TValidateCb,
} from '../interfaces/IBot';
import type { IStepParam } from './CommandReg';
import { validators } from '../../components/validate/validators';

type PreparedOptions = readonly { text: string; lower: string }[];

function optionIndexOf(
    options: readonly string[],
    prepared: PreparedOptions | undefined,
    command: string,
    original: string,
): number {
    for (let i = 0; i < options.length; i++) {
        const value = options[i]!;
        const cached = prepared?.[i];
        // Пользователь может изменить список после регистрации формы.
        const lower = cached?.text === value ? cached.lower : value.toLowerCase();
        if (lower === command || lower === original) {
            return i;
        }
    }
    return -1;
}

/**
 * Зарегистрированная форма с подготовленными настройками (для шагов addForm).
 */
interface IFormRuntime {
    /** Имя формы */
    name: string;
    /** Настройки формы */
    form: IAddFormOptions<BotController, Record<string, unknown>>;
    /** Команды отмены в нижнем регистре */
    cancelCommands: string[];
    /** Триггеры возврата назад в нижнем регистре: команды и текст кнопки (пусто — back не настроен) */
    backCommands: string[];
    /** Текст отмены */
    cancelText: string;
    /** Надпись кнопки пропуска в нижнем регистре */
    skipText: string;
    /** Предел попыток формы (проверен при регистрации; null — не ограничен) */
    maxAttempts: number | null;
    /** Текст отказа при исчерпании попыток */
    onExhaustedText: string;
}

/**
 * Служебное состояние формы: история переходов для `back` и счётчик неверных
 * попыток текущего поля. Хранится отдельно от пользовательского контекста.
 */
interface IFormMeta {
    history?: number[];
    __attempts?: number;
}

/**
 * Ключ счётчика неверных попыток в служебном состоянии формы: попытки считаются для
 * текущего поля, поэтому одного счётчика на форму достаточно.
 */
const ATTEMPTS_KEY = '__attempts';

/**
 * Колбеки регистрации шагов: форма живёт на шагах (`__form_<formName>_<idx>`),
 * а реестр шагов принадлежит `Bot`, поэтому добавление/удаление приходят снаружи.
 */
export interface IFormWizardHooks {
    /** Добавляет шаг (Bot.addStep) */
    addStep: (stepName: string, handler: IStepParam['cb']) => void;
    /** Удаляет шаг (Bot.removeStep) */
    removeStep: (stepName: string) => void;
}

/**
 * Движок многошаговых форм (опросников): хранит реестр форм и обрабатывает
 * шаги `__form_<formName>_<idx>` — отмена, выход по чужой кнопке (`escape`),
 * пропуск, проверка и переход к следующему полю.
 *
 * Состояние формы (частичные ответы) лежит в `ctx.userData.__formdata_<formName>`,
 * контекст — в `ctx.userData.__formctx_<formName>`, служебные история и счётчик
 * попыток — в `ctx.userData.__formmeta_<formName>`; после заполнения или отмены
 * поля получают значение `null` (не удаляются: Алиса очищает поле
 * `user_state_update` только значением `null`).
 *
 * Внутренний класс ядра: вызывается из `Bot.addForm`/`startForm`/`removeForm`/`clearSteps`.
 * @internal
 */
export class FormWizard {
    readonly #appContext: AppContext;
    readonly #hooks: IFormWizardHooks;

    /**
     * Зарегистрированные формы (addForm): нужны startForm, чтобы задать первый вопрос.
     */
    readonly #forms = new Map<string, IAddFormOptions<BotController, Record<string, unknown>>>();
    /**
     * Индекс полей зарегистрированных форм для переходов `next` и back-навигации:
     * имя формы → (имя поля → номер поля). Вложенная карта, а не склейка ключей:
     * имена с подчёркиваниями не должны давать коллизий между формами.
     */
    readonly #keyMap = new Map<string, Map<string, number>>();

    constructor(appContext: AppContext, hooks: IFormWizardHooks) {
        this.#appContext = appContext;
        this.#hooks = hooks;
    }

    /**
     * Регистрирует форму и создаёт по шагу на каждое поле.
     * @param formName Уникальное имя формы
     * @param form Настройки формы (уже приведённые к базовому контроллеру)
     */
    add(formName: string, form: IAddFormOptions<BotController, Record<string, unknown>>): void {
        this.#forms.set(formName, form);
        const backCommands = form.back
            ? [
                  ...(Array.isArray(form.back.command) ? form.back.command : [form.back.command]),
                  // Кнопка отправляет свой текст сообщением — он тоже триггер возврата.
                  form.back.text ?? 'Назад',
              ]
                  .map((command) => command.trim().toLowerCase())
                  .filter(Boolean)
            : [];
        const runtime: IFormRuntime = {
            name: formName,
            form,
            cancelCommands: (form.cancelCommands ?? ['отмена', 'cancel']).map((s) =>
                s.toLowerCase(),
            ),
            backCommands,
            cancelText: form.cancelText ?? 'Форма отменена.',
            skipText: (form.skipText ?? 'Пропустить').toLowerCase(),
            maxAttempts: this.#normalizeAttempts(form.maxAttempts, `форма "${formName}"`),
            onExhaustedText:
                form.onExhaustedText ?? 'Превышен лимит попыток ввода. Форма завершена.',
        };
        let usedNext = false;
        const fieldIndex = new Map<string, number>();
        this.#keyMap.set(formName, fieldIndex);
        form.fields.forEach((field, index) => {
            fieldIndex.set(field.name, index);
            if (field.next) {
                usedNext = true;
            }
            // Неверный предел попыток поля предупреждает при регистрации,
            // как и неверный `next`: конфигурация статична.
            if (field.maxAttempts !== undefined) {
                this.#normalizeAttempts(
                    field.maxAttempts,
                    `поле "${field.name}" формы "${formName}"`,
                );
            }
            const options = field.options?.map((text) => ({ text, lower: text.toLowerCase() }));
            this.#hooks.addStep(`__form_${formName}_${index}`, (ctx: BotController) =>
                this.#runFormStep(ctx, runtime, index, options),
            );
        });
        if (usedNext) {
            form.fields.forEach((field) => {
                const nextProp = field.next;
                if (typeof nextProp === 'string') {
                    if (!fieldIndex.has(nextProp)) {
                        // Критическая ошибка: форма настроена неверно
                        this.#appContext.logError(
                            `Form "${formName}": поле "${field.name}" ссылается на несуществующее поле "${nextProp}" в next.`,
                        );
                    }
                }
            });
        }
    }

    /**
     * Запускает форму: задаёт первый вопрос и переводит пользователя на шаг
     * первого поля. Ответы прошлой незавершённой попытки сбрасываются.
     * @param ctx Контроллер текущего запроса
     * @param formName Имя формы
     * @param context Данные для формы (хранятся в `userData` до конца формы)
     * @returns `true`, если форма запущена; `false`, если форма не найдена или в ней нет полей
     */
    start(ctx: BotController, formName: string, context: TFormContext = {}): boolean {
        const form = this.#forms.get(formName);
        const firstField = form?.fields[0];
        if (!form || !firstField) {
            this.#appContext.logWarn(
                `Bot.startForm(): форма "${formName}" не зарегистрирована или не содержит полей.`,
            );
            return false;
        }
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        dataRec[`__formdata_${formName}`] = {};
        dataRec[`__formmeta_${formName}`] = {};
        const contextKey = `__formctx_${formName}`;
        if (Object.keys(context).length) {
            dataRec[contextKey] = context;
        } else if (dataRec[contextKey] !== undefined) {
            // null, а не delete: Алиса очищает поле user_state_update только значением null
            dataRec[contextKey] = null;
        }
        ctx.thisIntentName = `__form_${formName}_0`;
        this.#askFormField(ctx, form, firstField, context, null);
        return true;
    }

    /**
     * Удаляет форму по имени вместе с её шагами. Шаги формы — только
     * `__form_<formName>_<число>`: форма `user` не задевает шаги формы `user_2`.
     * @param formName Имя формы
     */
    remove(formName: string): void {
        this.#keyMap.delete(formName);
        this.#forms.delete(formName);
        const stepPrefix = `__form_${formName}_`;
        const formSteps: string[] = [];
        this.#appContext.steps.forEach((step) => {
            if (!step.stepName.startsWith(stepPrefix)) {
                return;
            }
            const suffix = step.stepName.slice(stepPrefix.length);
            if (/^\d+$/.test(suffix)) {
                formSteps.push(step.stepName);
            }
        });
        for (const stepName of formSteps) {
            this.#hooks.removeStep(stepName);
        }
    }

    /**
     * Очищает реестр форм. Вызывается из `Bot.clearSteps` — сами шаги уже удалены там.
     */
    clear(): void {
        this.#forms.clear();
        this.#keyMap.clear();
    }

    /**
     * Возврат к предыдущему полю по `back.command`: снимает текущий шаг с пути
     * (`history`), очищает ответы полей после предыдущего и повторяет вопрос со
     * старым значением — пользователь его редактирует, а не вводит заново.
     * В начале формы просто повторяет первый вопрос, дальше назад хода нет.
     * @param ctx Контроллер
     * @param runtime Форма
     */
    #goBack(ctx: BotController, runtime: IFormRuntime): void {
        const { form, name } = runtime;
        if (!form || !form?.fields[0]) {
            return;
        }
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        const meta = this.#formMeta(ctx, name);
        const context = this.#formContext(ctx, name);
        const answers = (dataRec[`__formdata_${name}`] ?? {}) as Record<string, unknown>;
        const history = meta.history;

        // Если истории нет, она повреждена или мы в самом начале (history.length <= 1)
        if (!Array.isArray(history) || history.length <= 1) {
            // Не даем выйти за начало формы, просто показываем первый вопрос снова
            // или можно написать "Вы уже в начале формы"
            meta.history = [0];
            meta[ATTEMPTS_KEY] = 0;
            dataRec[`__formmeta_${name}`] = meta;
            ctx.thisIntentName = `__form_${name}_0`;
            this.#askFormField(ctx, form, form.fields[0], context, null);
            return;
        }

        history.pop(); // Удаляем текущий шаг
        let prevIndex = history[history.length - 1] ?? 0;
        // История персистится в userData: после изменения числа полей формы или
        // повреждения данных индекс мог оказаться нечисловым/вне списка — тогда
        // форма просто возвращается к началу, а не падает TypeError на каждом
        // запросе (500 с вечным реплаитом доставки).
        if (!Number.isInteger(prevIndex) || prevIndex < 0 || prevIndex >= form.fields.length) {
            prevIndex = 0;
            meta.history = [0];
        }
        const prevField = form.fields[prevIndex] as IAddFormField;

        for (let i = prevIndex + 1; i < form.fields.length; i++) {
            const fieldName = (form.fields[i] as IAddFormField).name;
            if (answers[fieldName] !== undefined) {
                delete answers[fieldName];
            }
        }
        dataRec[`__formdata_${name}`] = answers;
        // Назад — редактирование, а не продолжение счёта попыток.
        meta[ATTEMPTS_KEY] = 0;
        dataRec[`__formmeta_${name}`] = meta;

        // Переходим на предыдущий шаг
        ctx.thisIntentName = `__form_${name}_${prevIndex}`;
        // Задаем вопрос, подставляя СТАРОЕ значение, чтобы пользователь мог его отредактировать
        const oldAnswer = answers[prevField.name];
        this.#askFormField(ctx, form, prevField, context, null, oldAnswer);
    }

    /**
     * Приводит значение `maxAttempts` к валидному пределу: целое число от 1.
     * Неверное значение (0, дробное, строка) не ограничивает попытки — форма
     * не должна блокировать ввод из-за опечатки в конфигурации, но в логе
     * о ней сообщается при регистрации.
     * @param value Значение из конфигурации поля или формы
     * @param scope Для диагностики: «форма "..."» или «поле "..." формы "..."»
     * @returns Предел попыток или null, если попытки не ограничены
     */
    #normalizeAttempts(value: number | undefined, scope: string): number | null {
        if (value === undefined) {
            return null;
        }
        if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
            return value;
        }
        this.#appContext.logWarn(
            `Form: ${scope} задал maxAttempts=${String(value)} — попытки не ограничены ` +
                '(нужно целое число от 1).',
        );
        return null;
    }

    /**
     * Действующий предел неверных попыток поля: валидное своё значение поля
     * перекрывает значение формы. Неверное значение поля (предупредило при
     * регистрации) не ограничивает попытки: блокировать ввод из-за опечатки
     * в конфигурации хуже, чем оставить неограниченный повтор.
     * @param runtime Форма
     * @param field Поле
     * @returns Предел попыток или null, если не ограничены
     */
    #effectiveMaxAttempts(runtime: IFormRuntime, field: IAddFormField): number | null {
        if (field.maxAttempts !== undefined) {
            return typeof field.maxAttempts === 'number' &&
                Number.isInteger(field.maxAttempts) &&
                field.maxAttempts >= 1
                ? field.maxAttempts
                : null;
        }
        return runtime.maxAttempts;
    }

    /**
     * Завершает форму по исчерпанию попыток: снимает состояние и уводит запрос
     * в ветку отказа — свой колбек поля/формы, иначе стандартный текст.
     * Вызывается ПОСЛЕ фиксации неверного ответа в состоянии.
     * @param ctx Контроллер
     * @param runtime Форма
     * @param field Поле
     * @param context Пользовательский контекст формы (без служебных полей)
     */
    #exhaustForm(
        ctx: BotController,
        runtime: IFormRuntime,
        field: IAddFormField,
        context: TFormContext,
    ): void | Promise<void> {
        // Снимок ответов до завершения: форма очищает userData, а колбеку ветки
        // отказа они ещё могут пригодиться (эскалация оператору, лог).
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        const answers = {
            ...((dataRec[`__formdata_${runtime.name}`] ?? {}) as Record<string, unknown>),
        };
        const exhaustCb = field.onExhausted ?? runtime.form.onExhausted;
        this.#finishForm(ctx, runtime.name);
        if (exhaustCb) {
            return exhaustCb(ctx, answers, context);
        }
        ctx.text = runtime.onExhaustedText;
    }

    /**
     * Обрабатывает ответ на поле формы: отмена, выход по чужой кнопке (`escape`), пропуск,
     * проверка ответа и переход к следующему полю.
     * @param ctx Контроллер
     * @param runtime Форма
     * @param index Номер поля
     * @param options Варианты, подготовленные при регистрации поля
     * @returns `false` — запрос уходит обычному конвейеру (выход по `escape`)
     */
    #runFormStep(
        ctx: BotController,
        runtime: IFormRuntime,
        index: number,
        options: PreparedOptions | undefined,
    ): void | false | Promise<void | false> {
        const field = runtime.form.fields[index] as IAddFormField;
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        const command = ctx.userCommand ?? '';
        const userText = command.trim().toLowerCase();
        if (runtime.cancelCommands.includes(userText)) {
            this.#finishForm(ctx, runtime.name);
            ctx.text = runtime.cancelText;
            return;
        }
        // Алиса может убрать пунктуацию из команды, оставив её в исходной реплике.
        const raw = ctx.originalUserCommand ?? '';
        const original = raw === command || raw === userText ? userText : raw.trim().toLowerCase();
        let optionIndex = -1;
        if (field.optional || field.options) {
            if (
                field.optional &&
                (runtime.skipText === userText || runtime.skipText === original)
            ) {
                return this.#nextFormField(ctx, runtime, index, null);
            }
            if (field.options) {
                optionIndex = optionIndexOf(field.options, options, userText, original);
            }
        }
        // Точное совпадение с командой возврата проверяется после вариантов
        // ответа: «Назад» может быть значением самого поля.
        if (
            optionIndex === -1 &&
            runtime.backCommands.length > 0 &&
            (runtime.backCommands.includes(userText) || runtime.backCommands.includes(original))
        ) {
            return this.#goBack(ctx, runtime);
        }
        if (
            runtime.form.escape &&
            optionIndex === -1 &&
            (ctx.eventType === 'callback' ||
                this.#appContext.command.getExactMatchCommand(userText) !== undefined)
        ) {
            // Чужая кнопка или команда: выходим из формы, запрос обработают команды.
            this.#finishForm(ctx, runtime.name);
            return false;
        }
        return this.#readFormAnswer(ctx, runtime, field, optionIndex).then((result) => {
            if ('error' in result) {
                const meta = this.#formMeta(ctx, runtime.name);
                const context = this.#formContext(ctx, runtime.name);
                const limit = this.#effectiveMaxAttempts(runtime, field);
                if (limit !== null) {
                    const attempts =
                        typeof meta[ATTEMPTS_KEY] === 'number'
                            ? (meta[ATTEMPTS_KEY] as number) + 1
                            : 1;
                    // Счётчик сразу в состоянии: попытки одного поля должны
                    // пережить перезапуск процесса, как и остальные ответы формы.
                    meta[ATTEMPTS_KEY] = attempts;
                    dataRec[`__formmeta_${runtime.name}`] = meta;
                    if (attempts >= limit) {
                        return this.#exhaustForm(ctx, runtime, field, context);
                    }
                }
                this.#askFormField(ctx, runtime.form, field, context, result.error);
                // Остаёмся на этом же шаге: на следующий запрос пользователь попадёт сюда.
                ctx.thisIntentName = `__form_${runtime.name}_${index}`;
                return;
            }
            return this.#nextFormField(ctx, runtime, index, result);
        });
    }

    /**
     * Колбек валидации поля: по имени — из встроенных `validators`, иначе —
     * функция, заданная в поле. Неизвестное имя даёт `undefined` — проверка
     * пропускается, но конфигурация формы статична, поэтому опечатка видна
     * в предупреждении лога.
     * @param validate Имя встроенного правила или функция поля
     */
    #getValidateCb(validate: IAddFormField['validate']): TValidateCb | undefined {
        if (typeof validate !== 'string') {
            return validate;
        }
        if (!validators[validate]) {
            this.#appContext.logWarn(
                `Form: неизвестное имя правила валидации "${validate}" — поле принято без проверки.`,
            );
            return undefined;
        }
        return validators[validate]().validate;
    }

    /**
     * Колбек преобразования поля: по имени — из встроенных `validators`, иначе —
     * функция, заданная в поле. Неизвестное имя даёт `undefined` — ответ
     * сохраняется как есть (с предупреждением в логе).
     * @param parse Имя встроенного правила или функция поля
     */
    #getParseCb(parse: IAddFormField['parse']): TParseCb | undefined {
        if (typeof parse !== 'string') {
            return parse;
        }
        if (!validators[parse]) {
            this.#appContext.logWarn(
                `Form: неизвестное имя правила преобразования "${parse}" — ответ сохраняется без изменений.`,
            );
            return undefined;
        }
        return validators[parse]().parse;
    }

    /**
     * Проверяет ответ на поле: вариант из `options`, `validate`, затем `parse`.
     * @param ctx Контроллер
     * @param runtime Форма
     * @param field Поле
     * @param optionIndex Номер выбранного варианта (-1 — не вариант)
     * @returns Значение для ответов или ошибка (null — повторить вопрос без текста ошибки)
     */
    async #readFormAnswer(
        ctx: BotController,
        runtime: IFormRuntime,
        field: IAddFormField,
        optionIndex: number,
    ): Promise<{ value: unknown } | { error: string | null }> {
        // Ответ сохраняем в исходном регистре: userCommand адаптеры приводят
        // к нижнему регистру, что исказило бы имена, email и адреса.
        let answerText = (ctx.originalUserCommand ?? ctx.userCommand ?? '').trim();
        if (field.options) {
            if (optionIndex === -1) {
                return { error: runtime.form.invalidOptionText ?? 'Выберите один из вариантов.' };
            }
            answerText = field.options[optionIndex] as string;
        }
        const validate = this.#getValidateCb(field.validate);
        if (validate) {
            const isValid = await validate(answerText, ctx);
            if (isValid !== true) {
                return { error: typeof isValid === 'string' ? isValid : null };
            }
        }

        const parse = this.#getParseCb(field.parse);
        if (parse) {
            return parse(answerText, ctx);
        }
        return { value: answerText };
    }

    /**
     * Сохраняет ответ и задаёт следующий вопрос; после последнего поля завершает форму
     * и вызывает `onComplete`.
     * @param ctx Контроллер
     * @param runtime Форма
     * @param index Номер текущего поля
     * @param answer Ответ (`null` — поле пропущено)
     * @returns Промис `onComplete`, если форма завершена
     */
    #nextFormField(
        ctx: BotController,
        runtime: IFormRuntime,
        index: number,
        answer: { value: unknown } | null,
    ): void | Promise<void> {
        const { form, name } = runtime;
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        const answers = (dataRec[`__formdata_${name}`] ?? {}) as Record<string, unknown>;
        const fieldName = (form.fields[index] as IAddFormField).name;
        if (answer) {
            answers[fieldName] = answer.value;
        } else if (answers[fieldName] !== undefined) {
            // Пропуск после возврата «Назад»: старый ответ поля должен исчезнуть,
            // иначе onComplete получит значение, которое пользователь очистил.
            delete answers[fieldName];
        }
        dataRec[`__formdata_${name}`] = answers;
        const meta = this.#formMeta(ctx, name);
        const context = this.#formContext(ctx, name);

        const nextCb = form.fields[index]?.next;
        let nextIndex = index + 1;

        if (nextCb) {
            let targetFieldName: string | null | undefined;

            if (typeof nextCb === 'function') {
                // Передаем значение и ctx, не кастуем к string
                targetFieldName = nextCb(answer?.value, ctx);
            } else {
                targetFieldName = nextCb;
            }
            // Если функция осознанно вернула null/undefined, значит перехода нет
            if (targetFieldName) {
                const newIndex = this.#keyMap.get(name)?.get(targetFieldName);

                if (newIndex !== undefined) {
                    nextIndex = newIndex;
                } else {
                    // Ошибка в рантайме: динамическая функция вернула то, чего нет
                    this.#appContext.logError(
                        `Form "${name}": переход на несуществующее поле "${targetFieldName}".`,
                    );
                }
            }
        }
        const nextField = form.fields[nextIndex];
        if (!nextField) {
            this.#finishForm(ctx, name);
            // Возвращаем промис onComplete: шаг дождётся его, иначе async-колбек не успеет
            // выставить ctx.text до формирования ответа.
            return form.onComplete(ctx, answers, context);
        }
        if (nextIndex !== index) {
            if (!Array.isArray(meta.history)) {
                meta.history = [index];
            }
            meta.history.push(nextIndex);
        }
        // Верный ответ прерывает серию ошибок даже при возврате на то же поле.
        meta[ATTEMPTS_KEY] = 0;
        dataRec[`__formmeta_${name}`] = meta;
        ctx.thisIntentName = `__form_${name}_${nextIndex}`;
        this.#askFormField(ctx, form, nextField, context, null);
    }

    /**
     * Служебное состояние формы из `userData`. Для незавершённых форм,
     * начатых до разделения контекста и служебных полей, переносит `history`
     * и `__attempts` из `__formctx_<имя>` в `__formmeta_<имя>`.
     * @param ctx Контроллер
     * @param formName Имя формы
     * @returns Служебное состояние
     */
    #formMeta(ctx: BotController, formName: string): IFormMeta {
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        const metaKey = `__formmeta_${formName}`;
        const stored = dataRec[metaKey];
        if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
            return stored as IFormMeta;
        }
        if (stored !== undefined) {
            return {};
        }
        const contextKey = `__formctx_${formName}`;
        const legacy = dataRec[contextKey];
        if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) {
            return {};
        }
        const legacyContext = legacy as Record<string, unknown>;
        const meta: IFormMeta = {};
        let migrated = false;
        if (Array.isArray(legacyContext.history)) {
            meta.history = legacyContext.history as number[];
            delete legacyContext.history;
            migrated = true;
        }
        if (typeof legacyContext[ATTEMPTS_KEY] === 'number') {
            meta[ATTEMPTS_KEY] = legacyContext[ATTEMPTS_KEY] as number;
            delete legacyContext[ATTEMPTS_KEY];
            migrated = true;
        }
        if (!migrated) {
            return {};
        }
        dataRec[metaKey] = meta;
        dataRec[contextKey] = legacyContext;
        return meta;
    }

    /**
     * Контекст формы из `userData` (`{}`, если форма запущена без контекста).
     * @param ctx Контроллер
     * @param formName Имя формы
     * @returns Контекст
     */
    #formContext(ctx: BotController, formName: string): TFormContext {
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        return (dataRec[`__formctx_${formName}`] ?? {}) as TFormContext;
    }

    /**
     * Завершает форму: очищает ответы, контекст и служебное состояние, снимает шаг.
     * @param ctx Контроллер
     * @param formName Имя формы
     */
    #finishForm(ctx: BotController, formName: string): void {
        const dataRec = ctx.userData as unknown as Record<string, unknown>;
        // null, а не delete: Алиса (user_state_update) удаляет поле
        // из состояния пользователя только при значении null.
        dataRec[`__formdata_${formName}`] = null;
        if (dataRec[`__formctx_${formName}`] !== undefined) {
            dataRec[`__formctx_${formName}`] = null;
        }
        if (dataRec[`__formmeta_${formName}`] !== undefined) {
            dataRec[`__formmeta_${formName}`] = null;
        }
        ctx.thisIntentName = null;
    }

    /**
     * Задаёт вопрос поля формы: текст (с ошибкой прошлого ответа, если есть), кнопки
     * вариантов и кнопка пропуска необязательного поля.
     * @param ctx Контроллер
     * @param form Настройки формы
     * @param field Поле
     * @param context Контекст формы
     * @param error Текст ошибки прошлого ответа или null
     * @param oldAnswer Прошлый ответ поля: показывается в вопросе для
     *   редактирования при back-навигации
     */
    #askFormField(
        ctx: BotController,
        form: IAddFormOptions<BotController, Record<string, unknown>>,
        field: IAddFormField,
        context: TFormContext,
        error: string | null,
        oldAnswer?: unknown,
    ): void {
        let promptText =
            typeof field.prompt === 'function' ? field.prompt(ctx, context) : field.prompt;
        if (oldAnswer !== undefined && oldAnswer !== null) {
            promptText = `(Текущее значение: ${oldAnswer})\n${promptText}`;
        }
        ctx.text = (error ? `${error}\n` : '') + promptText;
        for (const option of field.options ?? []) {
            ctx.buttons.addBtn(option);
        }
        if (field.optional) {
            ctx.buttons.addBtn(form.skipText ?? 'Пропустить');
        }
        if (form.back) {
            ctx.buttons.addBtn(form.back.text ?? 'Назад');
        }
    }
}
