# Правила для AI-агента

Это проект-пример **на** umbot (публичный API), а не код фреймворка. Правила из корневого
`AGENTS.md` репозитория umbot к нему не применяются.

## Где что лежит

- `src/index.ts` — `createCoffeeBot`: команды, форма заказа, шаги, middleware.
- `src/menu.ts` — меню и цены, расчёт заказа, NLU-помощники.
- `src/config/` — `appConfig.ts` и `appParams.ts` (настройки и тексты).
- `src/types/` — типы `userData` (`ICoffeeUserData`).
- `src/dev.ts` — консольный запуск через `BotTest`, `src/server.ts` — webhook-сервер.
- `tests/coffee.test.ts` — сценарные тесты через `BotTest.simulate`.

## Команды

- `npm install` — установить зависимости.
- `npm run dev` — поговорить с ботом в консоли (выход — `exit`).
- `npm test` — тесты.
- `npm run build` — сборка TypeScript в `dist/`.
- `npm run lint` — ESLint.

## Правила

- Импортируйте только публичные точки входа umbot: `umbot`, `umbot/plugins`, `umbot/extPlugins`,
  `umbot/middleware`, `umbot/test`, `umbot/utils`, `umbot/validate`, `umbot/preload`, `umbot/build`.
  Папки `dist/` и `src/` пакета umbot — не публичный API.
- Логика разговора — `addCommand`, `addStep`, `addForm`; общее состояние пользователя — в `userData`
  (меняйте поля, не заменяйте объект `ctx.userData` целиком).
- Новый сценарий проверяйте тестом на `BotTest` без сети и реальных токенов.
- Комментарии и JSDoc — на русском, как в остальном проекте.

Документация: [README.md](./README.md) и [сайт umbot](https://www.maxim-m.ru/docs/umbot/) (руководство, справочник API, рецепты).
