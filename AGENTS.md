---
apply: always
mode: all
---

> **Scope.** This file is for developing the umbot framework itself (`src/`, `cli/`, `tests/`).
> If you are building a bot ON umbot in your own project, these rules do not apply — use the public API and see
> [README](README.md), [src/docs/GUIDE.md](src/docs/GUIDE.md) and [examples/umbot-demo/AGENTS.md](examples/umbot-demo/AGENTS.md).

You are an AI agent working with the umbot framework codebase. Your task is to modify the code, strictly adhering to architectural invariants, build order, and quality standards. Any deviation from these rules is considered an error.

1. Project Structure and Responsibilities
   Look at this map once. Don't try to guess file locations.
   src/
   ├── index.ts # MAIN ENTRY POINT. Exports only the public API. Any changes to exports here breaks backward compatibility.
   ├── build.ts # PUBLIC ENTRY POINT (umbot/build). Utility for running without boilerplate code (run() function).
   ├── plugins.ts # PUBLIC ENTRY POINT (umbot/plugins). Re-exports platform and DB adapters.
   ├── middleware.ts # PUBLIC ENTRY POINT (umbot/middleware). Re-exports the built-in middleware.
   ├── test.ts # PUBLIC ENTRY POINT (umbot/test). Export utilities for local console testing (BotTest).
   ├── Preload.ts # PUBLIC ENTRY POINT (umbot/preload). Pre-uploading images/sounds to platform servers to get cached tokens.
   ├── core/ # THE CORE OF THE FRAMEWORK. Has no dependencies on the plugins/ folder.
   │ ├── Bot.ts # Main orchestrator class (facade). Manages the lifecycle, middleware, and command registration. Internal subsystems live in core/utils/ as delegate classes — Bot.ts keeps public methods and delegates.
   │ ├── AppContext.ts # State storage: configs, tokens, plugin registry, logger, metrics.
   │ ├── utils/MemorySessionStorage.ts # In-process userData session (LRU + TTL, no timers): isLocalStorage on platforms without localStorage and no DB adapter.
   │ ├── utils/DeliveryDedup.ts # INTERNAL. Deduplication of platform webhook deliveries (retries).
   │ ├── utils/UserQueues.ts # INTERNAL. Per-user sequential execution of requests.
   │ ├── utils/PollingRunner.ts # INTERNAL. Long-polling loops for Telegram/VK/MAX.
   │ ├── utils/WebhookServer.ts # INTERNAL. Built-in HTTP webhook server (Bot.start/close).
   │ ├── utils/WebhookDelivery.ts # INTERNAL. HTTP and serverless delivery, acknowledgements and deduplication.
   │ ├── utils/PendingOperations.ts # INTERNAL. Shared drain of accepted deliveries and turns before shutdown.
   │ ├── utils/FormWizard.ts # INTERNAL. Multi-step forms engine (addForm/startForm).
   │ ├── utils/menu.ts # INTERNAL. Menu-from-screens factory (defineMenu).
   │ ├── utils/actions.ts # INTERNAL. Button-action factory (defineAction).
   │ ├── utils/outbound.ts # INTERNAL. Proactive outbound messages (send/broadcast).
   │ ├── utils/ShutdownSignals.ts # INTERNAL. SIGTERM/SIGINT subscriptions for graceful shutdown.
   │ ├── utils/http.ts # INTERNAL. HTTP helpers: readRequestData, send/defaultSend, getBearerToken, MAX_REQUEST_SIZE.
   │ ├── utils/promise.ts # INTERNAL. waitWithLimit, delayUnlessAborted.
   │ ├── utils/errors.ts # INTERNAL. BotBadRequestError.
   │ └── interfaces/ # Strict TypeScript contracts (IAppConfig, IAppParam, IPlatformAdapter, etc.).
   ├── controller/ # USER BUSINESS LOGIC.
   │ ├── BotController.ts# Base class that the user inherits. Contains text, buttons, card, nlu, userData, and state.
   │ └── BaseBotController.ts # Default controller implementation (fallback).
   ├── components/ # PLATFORM-INDEPENDENT UI/UX PRIMITIVES.
   │ ├── button/ # Button generation logic (Buttons, getButton).
   │ ├── card/ # Card and gallery logic (Card).
   │ ├── image/ # Data structures for images.
   │ ├── nlu/ # Parsing and extracting entities (Nlu, getFio, getDateTime).
   │ ├── sound/ # Sound effects and TTS management.
   │ └── standard/ # Helper components (e.g., Navigation for pagination).
   ├── plugins/ # ADAPTERS (PLATFORMS AND DB). Depend on core/ and components/, but NOT vice versa.
   │ ├── platforms/ # Adapters: Alisa, Telegram, Vk, Marusia, Max, Viber, SmartApp. Convert a universal response to a platform-specific format.
   │ └── db/ # Database adapters: FileAdapter, MongoAdapter, BaseDbAdapter.
   ├── api/ # NETWORK LAYER.
   │ └── request/Request.ts # Basic HTTP client for internal framework requests to external platform APIs.
   ├── models/ # ORM-LIKE LAYER.
   │ ├── Model.ts # Base class for working with data.
   │ ├── UsersData.ts # User data storage model.
   │ ├── ImageTokens.ts # Image token caching model.
   │ └── SoundTokens.ts # Audio token caching model.
   ├── utils/ # PURE FUNCTIONS AND UTILITIES. index.ts is a PUBLIC ENTRY POINT (umbot/utils).
   │ ├── standard/Text.ts # String manipulation, RegExp caching, text similarity checking.
   │ ├── standard/RegExp.ts # Safe compilation of regular expressions with ReDoS protection.
   │ └── standard/util.ts # File operations (fread, fwrite, isFile), working with objects.
   ├── middleware/ # Built-in request handlers (e.g., rateLimiter.ts).
   └── docs/ # Markdown documentation source files.
   tests/ # UNIT TESTS (Jest). The folder structure strictly follows the src/ structure.
   cli/ # Source code of the CLI utility (npx umbot create).
   benchmark/ # Scripts for stress testing performance (RPS, memory).
   live-test/ # Manual checks against REAL platform APIs (npm run live). Plain JS, not part of the npm package and not covered by Jest.
   examples/ # Runnable usage examples. Must keep compiling against the current public API.
   scripts/ # Build/maintenance helpers used by npm scripts (clean, fix-doc, audit-load, link-skills) and i18n-docs.js (docs translation).
   i18n/ # English docs: block translation cache (en/translations.json), glossary, config. Workflow — i18n/README.md. Not shipped.
   audit/ # Stored audit artifacts and reports. Not shipped.
   Important: cli/ is a product surface, not a helper sandbox. It generates code that users run in production. Any audit
   or change that affects project creation, templates, generated TypeScript, generated Docker/Yandex Cloud config, or
   flow.json processing MUST inspect cli/ and tests/cli/.
   cli/ has its own nested agent file: read cli/AGENTS.md BEFORE touching the generator. It holds the generator's
   internals (key functions, generation flow, generation rules, already-fixed bugs) — do not re-derive them from the
   code, and do not reintroduce a bug that is already listed there. The workflow for such changes is the
   umbot-cli-change skill; cli/AGENTS.md is kept up to date as part of those changes (Section 6).
2. Architectural Invariants (Strict Rules)
   Dependency Direction: Modules from src/plugins/ MAY import from src/core/, src/components/, and src/utils/. Modules from src/core/ or src/components/ MUST NOT import anything from src/plugins/.
   Public API Stability: Changing method signatures, class names, or removing exports from any public entry point is prohibited. Doing so will break code for library users. Any extension must be backwards compatible.
   The public entry points are exactly the keys of "exports" in package.json (verify there, do not trust this list if it drifts): src/index.ts (umbot), src/build.ts (umbot/build), src/plugins.ts (umbot/plugins), src/extPlugins.ts (umbot/extPlugins), src/middleware.ts (umbot/middleware), src/utils/index.ts (umbot/utils), src/validate.ts (umbot/validate), src/test.ts (umbot/test), src/Preload.ts (umbot/preload). Adding a new entry point means adding an "exports" key — that is a public API change and needs a CHANGELOG entry plus documentation.
   Export decision: every new helper, type or constant needs a conscious answer to "does anyone outside the framework need this?". Users write their own platform adapters, DB adapters and middleware; a missing export forces them to copy our logic, and a needless export must be supported forever. Both are mistakes.
   What to export (and document): what an extension author needs to do the same job as a built-in adapter/middleware: helpers the built-in adapters share (`pUtils` in `umbot/plugins`), types of a contract (`IButtonRowItem`, `IDbTableSchema`), values users pass or compare against. Test: "if a user writes their own Telegram-like adapter, would they have to re-implement this?" — if yes, export it.
   Keep module-private: implementation details that may change (internal markers like the `buttons.row()` group prefix, caches, retry delays, private state), and anything that only makes sense inside one class.
   Export chain: public entry points and the barrels leading to them (src/index.ts, src/plugins.ts, src/utils/index.ts, src/core/index.ts, src/components/_, src/models/_, etc.) list exports EXPLICITLY — no `export *`: any symbol added deep in the tree does not become public API by accident. Adding or removing a public symbol is a deliberate change: it must be visible in the diff review (the change description lists added and removed symbols) and is checked by consumer fixtures (`tests/helpers/typecheck.ts` compiles a consumer project against `dist/*.d.ts`) for the symbols those fixtures use; a symbol outside them is protected only by review. A new public symbol gets JSDoc with `@example`, a mention in the relevant doc (for adapter helpers — `src/docs/adapter/platformAdapter.md`) and a CHANGELOG `Добавлено` entry.
   Encapsulation: Use private fields (#field) for internal class state. The "any" type is prohibited. Use "unknown" with type narrowing or strict interfaces.
   Where a new feature lives (growth rule — default answer is "outside Bot"): ask three questions in order.
    1. Can it be implemented on the public API without quality loss? Yes → outside: middleware (request handling), a component (UX primitive), or a plugin in `umbot/plugins` (a ready-made scenario — e.g. `expressServer(bot)`: `webhookHandle` already works as an express middleware, so web-framework integrations do not belong in the core). "Out of the box" is about the package, not the class: a plugin in `umbot/plugins` is also out of the box.
    2. Needs internals AND is about correctness/security/performance of the pipeline itself (user queue, delivery dedup, ReDoS, timeouts)? Yes → into the core, but as a separate internal class in `src/core/utils/` with a thin delegate on `Bot` (like DeliveryDedup, UserQueues, PollingRunner, WebhookServer, FormWizard).
    3. Needs internals but is a convenience/scenario (forms, menus)? First check whether a core extension point (hook) lets the scenario live outside. Into the core only if the hook would cost more than the feature itself — record that as a conscious, justified exception.
       Existing scenario features were audited against this rule; decisions (feature → stays/moves, reason):
    - FormWizard (addForm/startForm) — stays in `core/utils/`: works through the step registry and `userData` internals of the request pipeline; public API has no equivalent extension point.
    - defineMenu/defineAction, send/broadcast — stay as thin delegates on `Bot`: implementable on the public API, but they ARE the public API since 3.1.6, so moving them to `umbot/plugins` is a breaking change (major-version candidates only).
    - Preload — stays a separate `umbot/preload` entry point: a ready-made scenario over the public API, already outside `Bot`.
    - Navigation — stays in `components/standard/`: a UX primitive, correct placement by the rule.
    - TTS via SpeechKit — stays in `plugins/platforms/API/`: a platform API client, not core.
      Nothing moves mid-cycle; the rule decides where NEW features go.
3. Workflow (Strict Algorithm)
   When you receive a code modification task, perform the steps strictly in the specified order. Do not proceed to the next step if the previous one is not completed successfully.
   Step 3.1 Analysis: Identify the affected files using the structure map from Section 1. Look for an existing spec or notes for the task BEFORE designing (untracked `*.md` in the root from `git status`, `audit/`): finding a spec after the implementation means redoing it.
   A spec (ТЗ) is input, not truth. For every requirement decide "agree / disagree and why" (does its premise hold in this code? does it contradict its own goal?). A disagreement goes to the user with the reason BEFORE implementing — never follow a wrong requirement silently, never drop one silently.
   Step 3.2 Plan: Formulate a brief plan of changes (which files, what logic). If the task allows several reasonable approaches (architecture, algorithm, data structure, placement, API shape), research the variants first — compare correctness, simplicity, hot-path cost, memory, backward compatibility — and record the chosen one and why (`.agents/quality-standards.md`, Section 2). If the right approach is obvious and unique, skip the comparison.
   Step 3.3 Modification: Make the changes to the code.
   Step 3.4 Persistence check: если с репозиторием могут работать параллельно (IDE, другой агент, аудит-скрипт), после правок проверь, что они физически сохранились (grep по ключевым маркерам правок), и коммить/фиксируй промежуточное состояние до того, как другой процесс сделает checkout/stash. Инструмент правок может отчитаться об успехе, а файл — быть откачен параллельным процессом.
   Step 3.5 Documentation: update JSDoc and every affected Markdown document in the SAME change (see Section 6). A feature whose documentation is missing is an unfinished task, not a follow-up item.
   Step 3.6 Verification (STRICT ORDER):
   Step 3.6.1: npm run build — Compile TypeScript. Tests cannot be run if the build fails. Fix type errors.
   Step 3.6.2: npm run test — Run Jest. Ensure that all tests pass, including new ones.
   Step 3.6.3: npm run prettier — Format code according to .prettierrc.
   Step 3.6.4: npm run lint — Check ESLint. Zero errors AND zero warnings: a warning is an unfixed defect, not noise. If there are any, you are responsible for fixing them yourself, not just reporting them.
   Step 3.6.5: Self-review — run the `umbot-code-review` checklist on your own diff as if someone else wrote it (full functions, skeptical filter, verdict). Green build/tests/lint are the entry ticket, not the verdict. Findings are fixed before the report, not listed as "known limitations". Code whose correctness depends on runtime behaviour (AbortSignal, timers, memory of long-lived objects) is checked on the minimum Node from `engines`, not only on the local one. The report states separately what was NOT verified (live platform APIs, manual scenarios).
   Step 3.7 Commit — only when the user asks for it. Never push unless the user explicitly asks.
   Commit message: the first line is `v-<version> <описание>`, where `<version>` is the CHANGELOG.md section the change belongs to (the topmost not-yet-released section, e.g. `v-3.1.4`), not necessarily the version in package.json. If the change closes an issue, put its URL right after the version: `v-3.1.4 https://github.com/max36895/umbot/issues/NNN <описание>`. The description is in Russian and says what was done — take it from this change's CHANGELOG entries or from the actual diff. For a large change, add a body with a short list of the main items.
   Commit does not mean release: do not change the release date in CHANGELOG.md and do not bump the version in package.json as part of a commit. If the version for the commit is unclear (no suitable CHANGELOG section), ask the user.
   Commit content: stage files explicitly by path, never `git add -A` / `git add .`. Before committing, read `git status`: every new file the change depends on (new `src/` modules, new tests) must be staged, and nothing unrelated may be staged — drafts, notes, local scripts, sandbox/repro files, `.env` and other secrets. If you are not sure whether a file belongs to the commit, ask the user instead of guessing.
4. Coding Standards
   Quality bar: every change must satisfy `.agents/quality-standards.md` — readable and simple code, no crutches or "temporary" solutions, no dead code, conscious complexity, bounded memory, measurable performance on the hot path, handled errors, validated external input, no obvious vulnerabilities; the solution is the best among reasonable alternatives (`.agents/quality-standards.md`, Section 2), and the diff passes `umbot-code-review` as if written by someone else. A change that works but violates this bar is not done. If a solution needs a crutch, stop and find the root cause; an exception is agreed with the owner and documented.
   Language: Comments and JSDoc must be in Russian. The wording must be clear and descriptive ("what it does" and "why"), without the formal style.
   Comments describe the code as it is NOW, not its history. No `Fix:` prefixes and no "раньше было X, теперь Y" / "как в прежних версиях" narratives: the history of a change belongs in CHANGELOG.md and the commit message. Write the reason the code must stay this way: "null, а не delete: Алиса очищает поле только значением null".
   Comment size: 1–2 lines. If the reason needs a paragraph, it goes into the JSDoc of the function or into the docs. Do not comment what the code already says, and do not repeat the same explanation in several files — explain once and refer to it. No unverified numbers ("блокирует поток на ~20 с") unless measured in this change. A comment copied from another file must be true in the new place (a `strict_prod` comment next to `setAppMode('dev')` is wrong).
   File structure: all `import` statements are at the top of the file, constants go after imports. Insert a new function/interface BEFORE the JSDoc block of the neighbouring function, never between a JSDoc block and the code it documents; after the edit, check that every touched function still has its own JSDoc directly above it. Methods are separated by one blank line.
   Concurrency: when several callers await one shared promise (connection dedup, cache warm-up), EVERY waiter must handle its rejection, not only the caller that created it. An unhandled rejection in a waiter inside the request path turns into HTTP 500 for the platform.
   Async: All promises must be processed (await or .catch()). "No-floating-promises" are prohibited.
   Performance:
   Avoid creating heavy objects or compiling RegExp inside hot loops. Use caching (see src/utils/standard/Text.ts and RegExp.ts).
   Request path (a request costs ~0.5–1.5 µs, so 0.1 µs is already 10%): no `async`/`.finally` without a real wait — return a value, a promise only when there is I/O; no eviction by iterating a `Map` from the start (V8 walks deleted "holes": O(capacity) per call — use a ring buffer or a linked list); no lookups by freshly concatenated string keys longer than 12 chars (`${platform}:${userId}` — use nested maps); import hot helpers from leaf modules, not barrels. Measure before/after on the same machine (`benchmark/comparison`, `npm run stress`); details — skills `umbot-code-review`, `umbot-code-audit`.
   Command search: exact string-literal match is checked before substring/regex slots; among candidates of the same stage, the winner is always the command registered first. Any change to `CommandReg`/`BotController._getCommand` (search plan, literal index, regex prefilter, groups) must keep that (documented in GUIDE and `addCommand`) and be checked with a differential test against the previous behavior.
   Strictly enforce ReDoS protection. The framework validates RegExp, but you also shouldn't generate vulnerable patterns (e.g., nested quantifiers (a+)+).
   Generated HTTP code and framework HTTP clients must have bounded timeouts. Do not generate or add unbounded fetch/request calls in request handlers.
   Security: Never log tokens or sensitive data in cleartext. Use built-in escaping. Custom loggers must receive masked secrets by default, including nested metadata; an explicit opt-out such as maskSecrets: false may keep raw values only when already supported by the public API.
   Generated artifacts must not persist plaintext tokens in commit-prone files such as serverless.yml, package.json, Dockerfile, README, or source files. Prefer environment variable references and keep real secrets only in ignored local files.
   CLI safety: generators must not silently overwrite user files. Any overwrite of a non-empty output directory requires an explicit force option and tests.
5. Testing Rules (Jest)
   Coverage: Any new logic branch (if, switch, try/catch) or new public method must be covered. Unit tests.
   Isolation: External dependencies (network, filesystem, database) must be locked (jest.fn(), jest.mock()). Do not make real network requests in tests.
   Structure: Test files should be located in the tests/ folder and follow the src/ folder structure. Naming: \*.test.ts.
   CLI tests: changes in cli/flowGenerator.js or cli/templates must be covered in tests/cli/. Generated projects must compile under their generated tsconfig assumptions, and production templates must be tested as user-facing product code.
6. Documentation
   Documentation is part of the change, not a follow-up. A change that adds a feature, adds or renames an option, changes default behavior, changes a platform limit, or changes CLI behavior is NOT done until the matching documentation is updated in the same change. "Code now, docs later" is an incomplete task, not a backlog item.
   JSDoc: Required for all public classes, methods, interfaces, and types exported externally. Must contain @param, @returns, and @example.
   Doc groups: module pages list what a developer needs first via `@group` tags (`Основное`, `Ответ пользователю`, `Хранение данных` in `umbot`; `Подключение платформ`, `Адаптеры платформ`, `Адаптеры баз данных`, `Свой адаптер`, `API платформ` in `umbot/plugins`); their order is `groupOrder` in `typedoc.json`. A new entity of the same kind (a platform adapter, a DB adapter, an API client) gets the same `@group` tag; a new group name must also be added to `groupOrder`.
   Markdown: update every document that describes the surface you touched. The map below is a starting point, not a whitelist — always grep the docs for the old name, default, or limit you changed.

    | Changed surface                                                    | Documentation to update                                                                                                                  |
    | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
    | Public method/option of `Bot`, `BotController`, components         | JSDoc + `src/docs/api-reference.md`; `src/docs/GUIDE.md` for a user-visible feature                                                      |
    | New or changed middleware                                          | `src/docs/middleware.md` (+ every place that lists the built-in middleware)                                                              |
    | Platform adapter: events, buttons, cards, limits                   | `src/docs/platform-integration.md`, `src/docs/platform-contract-comparison.md`, the matrix in Section 9, `.agents/platform-contracts.md` |
    | New platform                                                       | everything from the row above + `src/docs/getting-started.md` + the platform list in `README.md`                                         |
    | Config option, token, env variable                                 | `src/docs/configuration.md` (+ `src/docs/getting-started.md` when it appears in the quick start)                                         |
    | CLI (`create`, `create from-flow`, `validate`, `stats`, templates) | `src/docs/json-format.md`, `README.md`, the CLI part of `src/docs/getting-started.md`                                                    |
    | DB adapter contract                                                | `src/docs/adapter/dbAdapter.md`, `src/docs/adapter/external-db-adapter-spec.md`                                                          |
    | `IPlatformAdapter` contract                                        | `src/docs/adapter/platformAdapter.md`, `src/docs/adapter/readme.md`                                                                      |
    | `BotTest`, test utilities                                          | `src/docs/testing.md`                                                                                                                    |
    | Deployment, Docker, cloud                                          | `src/docs/deployment.md`                                                                                                                 |
    | Performance, guarantees, measured limits                           | `src/docs/performance-and-guarantees.md`, `src/docs/BENCHMARKS.md`                                                                       |
    | HTTP client, timeouts                                              | `src/docs/http-client.md`                                                                                                                |
    | Behavior users must migrate to                                     | the `Миграция` block of the release section in CHANGELOG.md; `src/docs/migration-2x-to-3x.md` when 2.x → 3.x is affected                 |

    If you deliberately leave a document untouched, say so in the report with the reason. Silence is read as "forgot".
    One fact — one place. `GUIDE.md` is the learning path (concepts, commands/steps, state, components); signatures and
    tables live in `api-reference.md`, topics in their own documents, ready-made solutions in `recipes.md`. In GUIDE give
    a short explanation and a link instead of copying a reference section: duplicated copies drift apart, and
    `llms-full.txt` (built from all guides for AI agents) then contains two contradicting answers.
    Documentation audit: CHANGELOG.md is the checklist. Every entry of the current (not yet released) section and of the last released sections must be traceable to a place in the documentation. An entry with no documented counterpart is a documentation gap — report it and fix it, do not accept it silently.

    CHANGELOG.md: add an entry when a change adds a public feature, changes API behavior, or fixes a critical bug. Choosing the target section is strict:
    - Never write into `[Unreleased]` and never create such a section. Every entry goes into an explicitly named version section.
    - Read the top of CHANGELOG.md first. If the topmost section is not released yet — it has no date, it has a future date, or its version equals the version in package.json and has not been published — write into THAT section. Do not create a second section for the same version.
    - If there is no such section, ask the user for the target version number and the planned release date, then wait for the answer. Never invent a version bump, and never assume today's date is the release date.
    - Section names in this project are Russian: Добавлено / Изменено / Исправлено / Безопасность / Обновлено / Миграция / Документация.
    - Breaking changes: a separate `### Миграция с X.Y.z` block at the top of the release section, plus «(См. «Миграция с X.Y.z»)» references in the matching `Изменено` entries.
    - After editing CHANGELOG.md (or any large Markdown file), re-read the edited section: the file header `# История изменений` must occur exactly once, and no text may be pasted into the middle of another entry. Edit tools occasionally insert a fragment in the wrong place.

7. Forbidden Actions
   Breaking dependency direction (the core does not depend on plugins).
   Breaking backward compatibility of the public API.
   Leaving code that fails npm run build. npm run test, npm run prettier, or npm run lint (errors or warnings).
   Write tests that depend on the order of other tests.
   Ignore linter errors or warnings, assuming "it doesn't matter."
   Ship a code change that violates `.agents/quality-standards.md`: crutches, temporary solutions, dead code, unhandled errors, unbounded memory growth, or obvious vulnerabilities.
   Ship a new feature, option, or behavior change without updating the documentation that describes it (Section 6).
   Write a CHANGELOG entry into [Unreleased], or invent a release version/date instead of asking the user (Section 6).
   If the task is ambiguous or requires violating architectural invariants, stop at the "Plan" stage, ask a clarifying question, and wait for a response.
8. Available Skills (for umbot contributors)
   The following skills live in `.agents/skills/` — the single source. The shared quality bar for all code changes is `.agents/quality-standards.md`; every code-writing skill references it and treats its violations as defects. `npm i` links `.claude/skills` to it (prepare hook, scripts/link-skills.js), so Claude Code can load them; `npm run skills:link` recreates the link. Use a skill when the task matches its scope:
    - **`umbot-platform-add`** — add a new platform adapter from scratch (skeleton in `src/plugins/platforms/<Name>/`, registration, tests).
    - **`umbot-platform-code-update`** — verify adapters/API-classes against current official platform APIs, plan migration (version bump / new feature / rework).
    - **`umbot-platform-code-audit`** — audit platform adapters for API contract violations (buttons, cards, signatures, limits) with mandatory verification discipline.
    - **`umbot-core-engineer`** — changes in `src/core/` (Bot.ts, AppContext, CommandReg) with backward compatibility checks.
    - **`umbot-add-middleware`** — add middleware in `src/middleware/` (production standards: factory pattern, types, tests, docs).
    - **`umbot-cli-change`** — changes in `cli/`: the `from-flow` generator, project templates, the `create`/`validate`/`stats`/`add` commands, Docker and deploy files.
    - **`umbot-code-audit`** — full code audit of `src/` + `cli/` (security, performance, concurrency) with Senior Review discipline.
    - **`umbot-code-review`** — review of a proposed diff/PR (correctness, invariants, regressions, test quality) before merge.
    - **`umbot-doc-audit`** — documentation audit and refactoring (Markdown + JSDoc), verified against real code and cross-checked with CHANGELOG.md to find features that shipped without documentation.
    - **`umbot-release-prepare`** — run pre-release checklist: build/test/prettier/lint, version bump, CHANGELOG audit, `npm pack` verification.
    - **`umbot-fix-bug`** — workflow for fixing a bug: reproducer test → root cause → minimal fix → regression test.
    - **`umbot-write-tests`** — how to design useful unit and integration tests: ideal, boundary, negative and worst-case scenarios, mandatory coverage of critical paths, then the mechanics (BotTest, logger stub, fetch mock, DB isolation).
9. Platform compatibility matrix (reference for contributors)

    | Platform | Text limit                              | Buttons (адаптер)                                                                 | Card types                                | Webhook signature                                         | Long polling            |
    | -------- | --------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------- | ----------------------- |
    | Alisa    | 1024                                    | 10                                                                                | BigImage, ItemsList, ImageGallery (до 10) | (none)                                                    | -                       |
    | Marusia  | 1024 (≠ ∅)                              | 10                                                                                | BigImage, ItemsList (image_id: int only)  | `x-marusia-signature` (opt-in HMAC, ключ `webhookSecret`) | -                       |
    | Telegram | 4096                                    | 40 (8 в ряду)                                                                     | Photo, MediaGroup                         | `x-telegram-bot-api-secret-token`                         | `getUpdates` (offset)   |
    | VK       | 4096 (VK: 9000; `messages.edit` — 4096) | 10 (5 в ряду; VK: клавиатура чата — 40, 10 рядов × 5)                             | Carousel                                  | `secret_key` in body                                      | Bots Long Poll (ts/key) |
    | Max      | 4000                                    | 30 рядов × 7 (3 для link/open_app/geo/contact); без row() — ряд на кнопку (до 30) | Inline keyboard                           | `x-max-bot-api-secret`                                    | `GET /updates` (marker) |
    | Viber    | 7000                                    | 6 колонок × 24 ряда; rich_media 6×7                                               | RichMedia                                 | `x-viber-content-signature`                               | -                       |
    | SmartApp | 250 (bubble)                            | 8                                                                                 | ListCard                                  | (none)                                                    | -                       |

    The numbers are the umbot adapter caps. Where a cap is below the platform limit, the cell shows the platform limit too (as `VK: …`). Platform limits come from the official documentation of the platform, recorded in `.agents/platform-contracts.md` — never from this table. When changing limits or adding platforms, update this table.

    Verified API contracts (field names, limits, upload formats, auth) and adapter-only production
    quirks live in `.agents/platform-contracts.md`. **Read it before changing adapters, API clients
    (`src/plugins/platforms/API/`), `Request.ts` or webhook handling**, and update it in the same change
    when a contract fact changes.

    Two rules apply to ANY code on the request path (adapters, `Bot.webhookHandle`, middleware):
    - Any update type Telegram/VK/Viber/MAX sends that the adapter cannot answer must still return HTTP 200. On 5xx Telegram replays the update forever, VK Callback API disables the server, and Viber refuses to register the webhook. Unknown events belong in `skipAutoReply`, never in `setQueryData() === false`.
    - Alisa and SmartApp provide NO webhook signature; Marusia's `x-marusia-signature` is verified only when opted in (`marusia_verify_signature` + `tokens.marusia.webhookSecret`). Everything in the payload — including `user_id` — is attacker-controlled. Never interpolate it into a URL or a query without escaping, never treat it as an authenticated identity, and never let a stream of new ids make per-request work grow (unbounded maps, O(n) eviction).

10. Anti-patterns — what NOT to do
    1. ❌ Do not reassign `ctx.userData = {...}` — merge keys instead (`Object.assign(ctx.userData, ...)` or direct assignments).
    2. ❌ Do not create `setTimeout`/`setInterval` without `.unref()` in library code — it blocks `process.exit()`.
    3. ❌ Do not call `console.log`/`console.error` directly in `src/` — always use `AppContext.logError`/`logWarn`/`log`.
    4. ❌ Do not return `null` where Promise<T> is declared without catching callers — use explicit `null` returns only where documented.
    5. ❌ Do not modify `ctx.requestObject` — it's the platform's raw payload, treat as read-only.
    6. ❌ Do not remove public methods from `src/index.ts` or signatures — treat as breaking change requiring major version bump and CHANGELOG entry.
    7. ❌ Do not use `eval`, `Function()`, `new Function()` in runtime code — ReDoS/injection risk.
    8. ❌ Do not create a file lock on `FileAdapter` — it's documented as single-process.
