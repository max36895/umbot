// Синхронные операции измеряем без await. Контрольная сумма заставляет использовать результат.
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');

function report(name, samples) {
    samples.sort((a, b) => a - b);
    const us = samples[Math.floor(samples.length / 2)];
    console.log(`${name}: ${us.toFixed(4)} µs/op, ${Math.round(1e6 / us)} op/s (медиана)`);
}

function benchSync(name, fn, expected, count = 200_000) {
    const samples = [];
    for (let round = -1; round < 5; round++) {
        global.gc?.();
        let sum = 0;
        const start = performance.now();
        for (let i = 0; i < count; i++) sum += fn(i);
        const elapsed = performance.now() - start;
        assert.equal(sum, expected * count, name);
        if (round >= 0) samples.push((elapsed * 1000) / count);
    }
    report(name, samples);
}

async function benchAsync(name, fn, check, count = 20_000) {
    const samples = [];
    for (let round = -1; round < 5; round++) {
        global.gc?.();
        let result;
        const start = performance.now();
        for (let i = 0; i < count; i++) result = await fn(i);
        const elapsed = performance.now() - start;
        check(result);
        if (round >= 0) samples.push((elapsed * 1000) / count);
    }
    report(name, samples);
}

function aliceRequest(text) {
    return {
        meta: {
            locale: 'ru-RU',
            timezone: 'Europe/Moscow',
            client_id: 'bench',
            interfaces: { screen: true },
        },
        request: { command: text, original_utterance: text, type: 'SimpleUtterance' },
        session: { session_id: 's1', message_id: 10, user_id: 'u1', new: false },
        state: { session: {} },
        version: '1.0',
    };
}

module.exports = { benchSync, benchAsync, aliceRequest };
