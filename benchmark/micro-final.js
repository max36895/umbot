// В каждой итерации начинается новый запрос без звуков.
const assert = require('node:assert/strict');
const { BaseBotController } = require('../dist');
const { benchSync } = require('./micro-runner');
const ctrl = new BaseBotController();
benchSync(
    'Сброс и обращение к Sound',
    () => {
        ctrl.clearStoreData();
        return Number(Boolean(ctrl.sound.sounds.length || ctrl.sound.isUsedStandardSound));
    },
    1,
);
assert.ok(ctrl.isSoundInit());
benchSync(
    'Сброс и проверка isSoundInit',
    () => {
        ctrl.clearStoreData();
        return Number(
            ctrl.isSoundInit() &&
                Boolean(ctrl.sound.sounds.length || ctrl.sound.isUsedStandardSound),
        );
    },
    0,
);
assert.ok(!ctrl.isSoundInit());
