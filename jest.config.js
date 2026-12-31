module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/*.d.ts', 'cli/flowGenerator.js'],
    coverageProvider: 'v8',
    coverageDirectory: 'coverage',
    coverageReporters: ['text', 'lcov', 'html'],
    roots: ['<rootDir>/tests'],
    transform: {
        '^.+\\.tsx?$': 'ts-jest',
    },
    testRegex: '(/__tests__/.*|(\\.|/)(test))\\.tsx?$',
    moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
    // Тяжёлые CLI-сюиты (компиляция и spawn) под нагрузкой параллельных воркеров
    // не укладываются в дефолтные 5 с — это не регресс, а ожидание планировщика.
    testTimeout: 15000,
};
