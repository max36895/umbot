import { readFileSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = new URL('../dist/', import.meta.url);
const barrels = new Set([
    'index.js',
    'plugins.js',
    'extPlugins.js',
    'api/index.js',
    'components/index.js',
    'controller/index.js',
    'core/index.js',
    'extPlugins/index.js',
    'models/index.js',
    'plugins/index.js',
    'utils/index.js',
]);

const requireAssignment = /^var ([\w$]+) = require\(("\.\/[^"\r\n]+")\);$/gm;
const namedGetter =
    /^Object\.defineProperty\(exports, "([\w$]+)", \{ enumerable: true, get: function \(\) \{ return ([\w$]+)\.([\w$]+); \} \}\);$/gm;
const namespaceAssignment = /^exports\.([\w$]+) = (__importStar\(require\("\.\/[^"\r\n]+"\)\));$/gm;
const exportDeclaration = /^exports\.[\w$. =]+ = void 0;$/gm;

function deferReexports(source) {
    const declared = new Set();
    for (const [declaration] of source.matchAll(exportDeclaration)) {
        for (const [, name] of declaration.matchAll(/exports\.([\w$]+) =/g)) {
            declared.add(name);
        }
    }
    const uses = new Map();
    for (const [, name, binding] of source.matchAll(namedGetter)) {
        if (declared.has(name)) {
            uses.set(binding, (uses.get(binding) ?? 0) + 1);
        }
    }
    const identifierCounts = new Map();
    for (const identifier of source.match(/[\w$]+/g) ?? []) {
        if (uses.has(identifier)) {
            identifierCounts.set(identifier, (identifierCounts.get(identifier) ?? 0) + 1);
        }
    }

    const deferred = new Map();
    const declarations = source.replace(requireAssignment, (line, binding, specifier) => {
        // Переносим только привязки, используемые исключительно геттерами реэкспорта.
        const getterCount = uses.get(binding);
        if (getterCount === undefined || identifierCounts.get(binding) !== getterCount + 1) {
            return line;
        }
        deferred.set(binding, specifier);
        return `var ${binding};`;
    });
    const updated = declarations
        .replace(namedGetter, (line, name, binding, member) => {
            const specifier = deferred.get(binding);
            if (!specifier) return line;
            // Сохраняем ссылку на модуль, чтобы геттеры на пути запроса обходились без require.
            return `defineLazyExport(exports, "${name}", { enumerable: true, get: function () { return (${binding} ??= require(${specifier})).${member}; } });`;
        })
        .replace(namespaceAssignment, (line, name, expression) => {
            if (!declared.has(name)) return line;
            // Сохраняем один объект пространства имён даже при создании обёртки __importStar.
            return `defineLazyExport(exports, "${name}", { enumerable: true, get: (() => { let namespace; return () => (namespace ??= ${expression}); })() });`;
        });
    // Имена экспортов для ESM определяет объявление exports.*. Лексер Node может отбросить
    // имя, если распознает Object.defineProperty с вычисляемым геттером.
    return updated === source
        ? source
        : updated.replace(
              '"use strict";\n',
              '"use strict";\nconst defineLazyExport = Object.defineProperty;\n',
          );
}

if (process.argv[2] === '--watch') {
    const { default: ts } = await import('typescript');
    const distPath = fileURLToPath(dist);
    const system = {
        ...ts.sys,
        writeFile(file, source, writeByteOrderMark) {
            const entry = relative(distPath, file).split(sep).join('/');
            const output = barrels.has(entry) ? deferReexports(source) : source;
            ts.sys.writeFile(file, output, writeByteOrderMark);
        },
    };
    const config = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
    const host = ts.createWatchCompilerHost(config, { declaration: true }, system);
    ts.createWatchProgram(host);
} else {
    for (const barrel of barrels) {
        const file = new URL(barrel, dist);
        const source = readFileSync(file, 'utf8');
        const updated = deferReexports(source);
        if (updated !== source) writeFileSync(file, updated);
    }
}
