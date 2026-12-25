// Синтетический линейный обход без индекса команд Bot.
const { Text } = require('../dist');
const { benchSync } = require('./micro-runner');
const commands = Array.from({ length: 1500 }, (_, i) => ({
    name: 'cmd_' + i,
    slots: [new RegExp('^' + i * 100 + '_cmd_' + i + '_\\d+$')],
}));
const map = new Map(commands.map((c) => [c.name, c]));
const match = (cmd) => Text.isSayText(cmd.slots, '50000_cmd_500_123', false, true);
benchSync(
    'Map, поиск',
    () => {
        for (const [name, cmd] of map) if (match(cmd)) return Number(name === 'cmd_500');
        return 0;
    },
    1,
    2000,
);
benchSync(
    'Array, поиск по индексу',
    () => {
        for (let i = 0; i < commands.length; i++)
            if (match(commands[i])) return Number(commands[i].name === 'cmd_500');
        return 0;
    },
    1,
    2000,
);
benchSync(
    'Array, поиск for..of',
    () => {
        for (const cmd of commands) if (match(cmd)) return Number(cmd.name === 'cmd_500');
        return 0;
    },
    1,
    2000,
);
const total = commands.reduce((sum, c) => sum + c.name.length, 0);
benchSync(
    'Map, сумма длин имён',
    () => {
        let n = 0;
        for (const cmd of map.values()) n += cmd.name.length;
        return n;
    },
    total,
    2000,
);
benchSync(
    'Array, сумма длин имён',
    () => {
        let n = 0;
        for (const cmd of commands) n += cmd.name.length;
        return n;
    },
    total,
    2000,
);
