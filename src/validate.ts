/**
 * Готовые правила валидации и преобразования ввода (`umbot/validate`).
 *
 * Набор типовых проверок для полей форм (`addForm`): `text`, `number`, `int`,
 * `date`, `email`, `phone`, `time`, `url`, `yesNo`. В поле формы правило
 * можно указать именем строкой (см. `TFormValidatorName` в `umbot`); правила
 * с опциями (`min`/`max`, `past`/`future`) вызываются фабрикой из набора
 * {@link validators}. Даты и время под правилами `date`/`time` разбирают
 * `Nlu.getDate`/`getTime`/`getDateTime`.
 *
 * @author Maxim-M <maximco36895@yandex.ru>
 * @packageDocumentation
 * @module validate
 */
export { validators } from './components/validate/validators';
export type {
    Rule as TValidateRule,
    IMinMaxOptions,
    IDateOptions,
} from './components/validate/validators';
