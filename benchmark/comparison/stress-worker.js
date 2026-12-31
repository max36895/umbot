// benchmark/comparison/stress-worker.js — воркер стресс-стенда. Запускается
// ТОЛЬКО как дочерний процесс из stress.js: по одному процессу на участника
// (изоляция куч — падение одного по heap limit не роняет стенд и не
// загрязняет чужие метрики GC).
//
// Контракт запуска:
//   node --expose-gc stress-worker.js <platformFile> <durationSec> <inflight> <sampleSec>
//   env STRESS_PARTICIPANT — имя участника ('umbot' | имя конкурента).
//
// Что делает:
//   - поднимает участника по описанию из файла платформы (тот же make/
//     setup/run, что в обычном стенде) — стресс меряет то же самое, но
//     под потоком;
//   - гоняет запросы скользящим окном in-flight (устойчивая нагрузка,
//     а не безлимитный burst);
//   - трафик-микс: точное/частичное/регулярка/fallback = 40/25/25/10,
//     1000 команд, ротация 1000 разных user_id (прогревает per-user пути
//     и кэши, а не одну ветку одного слота);
//   - раз в sampleSec сэмплит heapUsed/rss (тренд пола пилы кучи);
//   - суммирует паузы GC (perf_hooks observer) — доля времени в GC;
//   - в конце forceGC → retained-дельта против старта = утечка.
//
// Отчёт: одна строка 'STRESS_REPORT: {json}' в stdout (последняя такая
// строка читается родителем; console.log вне отчёта запрещён).
const { performance, PerformanceObserver } = require('perf_hooks');
const path = require('path');
const { buildStressRequest, stressParticipant } = require('./runner');

const [, , platformFile, durationSecArg, inflightArg, sampleSecArg] = process.argv;
const DURATION_MS = Math.max(5, parseInt(durationSecArg, 10) || 30) * 1000;
const INFLIGHT = Math.max(1, parseInt(inflightArg, 10) || 200);
const SAMPLE_MS = Math.max(1, parseInt(sampleSecArg, 10) || 1) * 1000;
const PARTICIPANT = process.env.STRESS_PARTICIPANT;

async function main() {
    if (!global.gc) {
        console.error('stress-worker требует --expose-gc (retained-замер утечки)');
        process.exit(1);
    }

    const opts = require(path.resolve(platformFile)).buildBenchOptions();
    const fw = await stressParticipant(opts, PARTICIPANT);

    // GC-наблюдатель: каждая пауза сборщика суммируется в gcPauseMs.
    let gcPauseMs = 0;
    const gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            gcPauseMs += entry.duration;
        }
    });
    gcObserver.observe({ entryTypes: ['gc'] });

    // Retained-база: после settle и GC — то, что процесс реально держит
    // до начала нагрузки.
    global.gc();
    await new Promise((r) => setTimeout(r, 200));
    const retainedBase = process.memoryUsage().heapUsed;

    const samples = [];
    const sampler = setInterval(() => {
        const mu = process.memoryUsage();
        samples.push({ t: performance.now(), heapUsed: mu.heapUsed, rss: mu.rss });
    }, SAMPLE_MS);

    const latencies = [];
    let totalSent = 0;
    let totalFailed = 0;

    // Равномерная выборка ограничивает память и не привязана к порядку запросов.
    const MAX_LATENCY_SAMPLES = 100_000;
    let maxLatency = 0;

    // Прогрев отсутствует намеренно: стресс отвечает на вопрос «как фреймворк
    // ведёт себя под потоком с самого начала», включая JIT-прогрев.
    const startMs = performance.now();
    const deadline = startMs + DURATION_MS;

    let inflight = 0;
    let nextId = 0;

    const launchOne = async () => {
        const i = nextId++;
        const req = buildStressRequest(i);
        // Ротация 1000 разных user_id: прогревает per-user пути и кэши
        // (сессии, кэши имён), а не одну ветку одного пользователя.
        const userId = 1000 + (i % 1000);
        const t0 = performance.now();
        try {
            await fw.run(fw.currentInst, req, i, userId);
            totalSent++;
        } catch {
            totalFailed++;
        }
        const latency = performance.now() - t0;
        maxLatency = Math.max(maxLatency, latency);
        const completed = totalSent + totalFailed;
        if (completed <= MAX_LATENCY_SAMPLES) {
            latencies.push(latency);
        } else {
            const index = Math.floor(Math.random() * completed);
            if (index < MAX_LATENCY_SAMPLES) {
                latencies[index] = latency;
            }
        }
    };

    // Разрыв цепочки микрозадач: fw.run быстрого фреймворка резолвится, не
    // выходя в macrotask, и бесконечная цепочка launchOne().then(pump) не
    // отдавала event loop никому — GC и setInterval-сэмплер памяти голодали,
    // куча росла без сборки мусора до OOM, а график выглядел как «16→16 МБ».
    // Раз в YIELD_INTERVAL_MS pump отдаёт управление через setImmediate
    // (macrotask): сэмплер и GC работают честно на любой длительности.
    const YIELD_INTERVAL_MS = 10;
    let lastYieldMs = performance.now();
    let yieldPending = false;

    // Скользящее окно: держим до INFLIGHT задач; завершение одной
    // немедленно запускает следующую, пока не наступит дедлайн.
    const pump = () => {
        if (yieldPending) {
            return;
        }
        while (inflight < INFLIGHT && performance.now() < deadline) {
            if (performance.now() - lastYieldMs > YIELD_INTERVAL_MS) {
                yieldPending = true;
                setImmediate(() => {
                    yieldPending = false;
                    lastYieldMs = performance.now();
                    pump();
                });
                return;
            }
            inflight++;
            launchOne().then(() => {
                inflight--;
                if (performance.now() < deadline) {
                    pump();
                }
            });
        }
    };
    pump();

    // Дожидаемся хвоста: без этого последние запросы выпадают из статистики.
    while (performance.now() < deadline || inflight > 0 || nextId === 0) {
        await new Promise((r) => setTimeout(r, 20));
        pump();
    }

    clearInterval(sampler);
    gcObserver.disconnect();

    const wallMs = performance.now() - startMs;
    // Квантили считаем ДО замера retained и затем освобождаем массив задержек:
    // живой к финальному GC массив попал бы в «утечку» участника.
    latencies.sort((a, b) => a - b);
    const q = (p) =>
        latencies.length
            ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]
            : 0;
    const quantiles = {
        p50Us: q(0.5) * 1000,
        p95Us: q(0.95) * 1000,
        p99Us: q(0.99) * 1000,
        maxUs: maxLatency * 1000,
    };
    latencies.length = 0;

    // Retained-финал: весь транзиентный мусор собран; разница с базой — утечка.
    global.gc();
    await new Promise((r) => setTimeout(r, 200));
    const retainedFinal = process.memoryUsage().heapUsed;
    const leakTotalKB = Math.max(0, (retainedFinal - retainedBase) / 1024);

    const firstSample = samples[0] || { heapUsed: retainedBase, rss: 0 };
    const lastSample = samples[samples.length - 1] || firstSample;

    const report = {
        participant: fw.name,
        durationMs: Math.round(wallMs),
        totalSent,
        totalFailed,
        rps: Math.round(totalSent / (wallMs / 1000)),
        ...quantiles,
        gcSharePct: (gcPauseMs / wallMs) * 100,
        heapFirstMB: firstSample.heapUsed / 1024 / 1024,
        heapLastMB: lastSample.heapUsed / 1024 / 1024,
        rssLastMB: lastSample.rss / 1024 / 1024,
        leakTotalKB,
        leakKB: totalSent > 0 ? leakTotalKB / (totalSent / 1000) : 0,
    };
    console.log('STRESS_REPORT: ' + JSON.stringify(report));
    setTimeout(() => process.exit(0), 50).unref();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
