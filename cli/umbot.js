#!/usr/bin/env node
'use strict';
/**
 * cli универсального фреймворка umbot для создания голосовых навыков и чат-ботов для различных платформ.
 * Скрипт позволяет создавать готовые шаблоны для вашего приложения.
 * @version 3.2.0
 * @author Maxim-M maximco36895@yandex.ru
 * @module
 */

const path = require('node:path');
const consoleController = require(path.join(__dirname, 'controllers', 'ConsoleController.js'));
const utils = require(path.join(__dirname, 'utils.js')).utils;

const argv = process.argv;

const param = {};
if (argv[2]) {
    param.command = argv[2].toLowerCase();
    param.hostname = '0.0.0.0';
    param.port = 3000;
    if (argv[3]) {
        // JSON-конфиг проекта читает только create: validate и другие команды получают
        // свой .json (flow.json) и сами сообщают об ошибках в нём.
        if (param.command === 'create' && argv[3].endsWith('.json')) {
            if (utils.isFile(argv[3])) {
                try {
                    const jsonParam = JSON.parse(utils.read(argv[3]));
                    // Проверяем name сразу при парсинге — с понятным сообщением.
                    if (!jsonParam.name) {
                        console.error(
                            `В файле "${argv[3]}" отсутствует поле "name" (имя проекта). Проект не создан. / The file "${argv[3]}" has no "name" field (project name). The project was not created.`,
                        );
                        process.exit(1);
                    }
                    param.appName = jsonParam.name;
                    param.params = jsonParam;
                    if (jsonParam.hostname) {
                        param.hostname = jsonParam.hostname;
                    }
                    if (jsonParam.port) {
                        param.port = jsonParam.port;
                    }
                } catch (e) {
                    console.error(`Ошибка чтения файла / Error reading file: ${e.message}`);
                    process.exit(1);
                }
            } else {
                console.error(`Не удалось найти файл / File not found: "${argv[3]}"`);
                process.exit(1);
            }
        } else if (param.command === 'create' && argv[3].startsWith('--')) {
            // Флаг на месте имени проекта: create --minimal создавал каталог
            // «__minimal» (непечатные символы заменялись на _) с кодом 0.
            console.error(
                `Не указано имя проекта: "${argv[3]}" — это флаг. / Project name is missing: "${argv[3]}" is a flag.\n` +
                    'Использование / Usage: npx umbot create <project-name> [--minimal] [--prod]',
            );
            process.exit(1);
        } else {
            param.appName = argv[3];
        }
    }
}
(async () => {
    try {
        await consoleController.main(param, argv);
    } catch (e) {
        console.error(`Ошибка / Error: ${e.message}`);
        process.exit(1);
    }
})();
