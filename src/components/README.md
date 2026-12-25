# Компоненты umbot

## Обзор

Команды и шаги описывают логику диалога, а компоненты — то, что видит пользователь:
текст, кнопки, карточки, изображения, звук. Один и тот же вызов
`controller.buttons.addBtn(...)` превращается в клавиатуру Telegram, кнопки
Алисы или rich-media Viber; формат и лимиты применяет адаптер платформы.
Поэтому в бизнес-логике не нужны платформенные ветки.

Компоненты разделяются на две категории:

1. **Системные компоненты**
    - Отвечают за корректное отображение UI элементов
    - Управляют взаимодействием с пользователем
    - Доступны через `BotController`

2. **Дополнительные компоненты**
    - Упрощают разработку
    - Предоставляют дополнительный функционал
    - Могут использоваться напрямую

## Системные компоненты

### Основные элементы

| Компонент | Описание                               | Доступ через   |
| --------- | -------------------------------------- | -------------- |
| Кнопки    | Интерактивные элементы управления      | `this.buttons` |
| Карточки  | Структурированное отображение контента | `this.card`    |
| NLU       | Обработка естественного языка          | `this.nlu`     |
| Звуки     | Управление аудиоконтентом              | `this.sound`   |

Важно: системные компоненты рекомендуется использовать через `BotController`, а не напрямую.

## Дополнительные компоненты

### Утилиты для создания элементов

Помимо компонентов, доступных через `BotController` (кнопки, карточки, звуки, NLU), фреймворк предоставляет функции для создания элементов напрямую. Они полезны при работе вне контроллера (например, в плагинах или middleware):

| Функция          | Описание                                  | Импорт                                   |
| ---------------- | ----------------------------------------- | ---------------------------------------- |
| `getButton`      | Создание кнопки                           | `import { getButton } from 'umbot'`      |
| `getLinkButton`  | Создание кнопки-ссылки                    | `import { getLinkButton } from 'umbot'`  |
| `getImage`       | Создание объекта изображения для карточки | `import { getImage } from 'umbot'`       |
| `SoundConstants` | Стандартные звуки платформ                | `import { SoundConstants } from 'umbot'` |

```ts
import { getButton, getLinkButton, getImage, type AppContext } from 'umbot';

declare const appContext: AppContext; // контекст текущего запроса или плагина
// Создание кнопки с payload
const btn = getButton(appContext, 'Нажми меня', null, { action: 'click' });

// Создание кнопки-ссылки
const link = getLinkButton(appContext, 'Перейти', 'https://example.com', null);

// Создание изображения для карточки
const img = getImage(appContext, '/path/to/image.png', 'Заголовок');
```

### Navigation

Компонент для удобной навигации по элементам меню и спискам.

#### Что умеет

- Постраничная навигация по элементам
- Отслеживание выбранных элементов
- Поддержка команд "Дальше" и "Назад"
- Работа с различными типами данных

#### Примеры использования

##### Базовая навигация

```ts
import { Navigation } from 'umbot';

const elements = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];
const maxVisibleElements = 5;
const nav = new Navigation(maxVisibleElements);

// Получение элементов текущей страницы
const showElements = nav.getPageElements(elements);
console.log(showElements); // -> [1,2,3,4,5]
```

##### Навигация с командами

```ts
import { Navigation } from 'umbot';

const elements = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];
const maxVisibleElements = 5;
const nav = new Navigation(maxVisibleElements);

// Первая страница. Произвольный текст ('спасибо') — не команда навигации,
// страница не меняется.
let showElements = nav.getPageElements(elements, 'спасибо');
console.log(showElements); // -> [1,2,3,4,5]

// Переход на следующую страницу
showElements = nav.getPageElements(elements, 'дальше');
console.log(showElements); // -> [6,7,8,9,0]

// Возврат на предыдущую страницу
showElements = nav.getPageElements(elements, 'назад');
console.log(showElements); // -> [1,2,3,4,5]
```

Обратите внимание: сравнение команд навигации чувствительно к регистру — стандартные команды
записаны строчными, поэтому передавайте `controller.userCommand` (адаптеры
приводят его к нижнему регистру) или другой нормализованный текст.

##### Работа с текущей страницей

```ts
import { Navigation } from 'umbot';

const elements = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];
const maxVisibleElements = 5;
const nav = new Navigation(maxVisibleElements);

// Установка текущей страницы
nav.thisPage = 1;

// Попытка перейти дальше последней страницы
let showElements = nav.getPageElements(elements, 'дальше');
console.log(nav.thisPage); // -> 1 (остаёмся на последней странице)

// Возврат на первую страницу
showElements = nav.getPageElements(elements, 'назад');
console.log(nav.thisPage); // -> 0
```

##### Работа со сложными объектами

```ts
import { Navigation } from 'umbot';

interface MenuItem {
    title: string;
    desc: string;
}

const elements: MenuItem[] = [
    {
        title: 'title 1',
        desc: 'desc 1',
    },
    {
        title: 'title 2',
        desc: 'desc 2',
    },
    {
        title: 'title 3',
        desc: 'desc 3',
    },
    {
        title: 'title 4',
        desc: 'desc 4',
    },
];

const maxVisibleElements = 2;
const nav = new Navigation(maxVisibleElements);

// Поиск элемента по значению поля
let selectedElement = nav.selectedElement(elements, 'title 1', 'title');
console.log(selectedElement); // -> {title: 'title 1', desc: 'desc 1'}

// Поиск на другой странице
nav.thisPage = 1;
selectedElement = nav.selectedElement(elements, 'title 4', 'title');
console.log(selectedElement); // -> {title: 'title 4', desc: 'desc 4'}
```

### Методы Navigation

| Метод             | Описание                                                                                                                                             | Параметры                                                                                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getPageElements` | Получение элементов текущей страницы                                                                                                                 | `elements`: массив элементов<br>`text?`: команда навигации                                                                                                              |
| `selectedElement` | Поиск выбранного элемента по значению (только среди элементов текущей страницы)                                                                      | `elements`: массив элементов<br>`text`: искомое значение<br>`keys?`: ключ или массив ключей для поиска в объекте<br>`thisPage?: number \| null`: номер текущей страницы |
| `getPageNav`      | Подписи кнопок пагинации (стрелки или номера страниц: «Назад» не отдаётся на первой, «Дальше» — на последней; при единственной странице — `['[1]']`) | `isNumber?`: boolean — показывать номера страниц вместо стрелок                                                                                                         |
| `getPageInfo`     | Информация о текущей странице: `"N страница из M"` (при единственной странице — пустая строка)                                                       | —                                                                                                                                                                       |
| `getMaxPage`      | Количество страниц                                                                                                                                   | `elements?`: массив элементов (если не передан — используется последний переданный массив, сохранённый в `this.elements`)                                               |
| `numberPage`      | Распознать команду вида `"2 страница"` и перейти на эту страницу                                                                                     | `text`: строка с командой                                                                                                                                               |

Примечание к `thisPage` в `selectedElement`: это позиционный параметр `number | null`.
При передаче числа он заменяет текущую страницу (0-indexed) до поиска; `null` — страница остаётся прежней.

### Свойства Navigation

| Свойство             | Тип      | Описание                           |
| -------------------- | -------- | ---------------------------------- |
| `thisPage`           | `number` | Номер текущей страницы (0-indexed) |
| `maxVisibleElements` | `number` | Максимум элементов на странице     |

## Что важно помнить

- **Разделяйте логику и представление.** Команда решает, что показать; компонент —
  как это выглядит. Лимиты и форматы платформ (кнопки VK — 5 в ряду, Viber — 6×7,
  MAX — 7/3; карточки Алисы — до 10 изображений в галерее) применяет адаптер,
  дублировать их в обработчике не нужно.
- **`Navigation` создавайте на каждый запрос.** В `userData` храните только
  `thisPage`: сам объект не сериализуется и не переживает запрос.
- **Команды навигации регистрозависимы.** Стандартные команды — `дальше`, `вперед`,
  `назад`; передавайте `controller.userCommand` (адаптеры приводят его к нижнему
  регистру) или другой нормализованный текст.
- **Сначала навигация, потом подписи.** `getPageNav()` и `getPageInfo()` вызывайте
  после `getPageElements()` или `selectedElement()`, когда `thisPage` уже обновлён.
- **Вне контроллера нужен `appContext`.** `getButton`/`getImage` принимают его первым
  аргументом; возьмите `controller.appContext` или `bot.getAppContext()`.
- **Системные компоненты не заменяйте своими.** `controller.buttons`, `controller.card`,
  `controller.nlu` и `controller.sound` уже связаны с адаптером и состоянием запроса.
