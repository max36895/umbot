/**
 * MongoAdapter принимает host из конфигурации как со схемой, так и без неё.
 */
import { AppContext } from '../../src';
import { MongoAdapter } from '../../src/plugins';

interface IFakeMongo {
    __uris: string[];
    MongoClient: new (
        uri: string,
        options: unknown,
    ) => {
        connect: () => Promise<unknown>;
        db: () => { command: () => Promise<{ ok: number }> };
        close: () => Promise<void>;
    };
    ServerApiVersion: { v1: string };
}

function makeFakeMongo(): IFakeMongo {
    const uris: string[] = [];
    class FakeMongoClient {
        constructor(uri: string) {
            uris.push(uri);
        }
        async connect(): Promise<this> {
            return this;
        }
        db(): { command: () => Promise<{ ok: number }> } {
            return { command: async () => ({ ok: 1 }) };
        }
        async close(): Promise<void> {
            return;
        }
    }
    return {
        __uris: uris,
        MongoClient: FakeMongoClient,
        ServerApiVersion: { v1: '1' },
    };
}

function makeContext(host: string): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ error: () => {}, warn: () => {} });
    ctx.setAppConfig({ db: { host, database: 'test' } });
    return ctx;
}

async function connectWithHost(host: string): Promise<IFakeMongo> {
    const adapter = new MongoAdapter();
    adapter.init(makeContext(host));
    const fake = makeFakeMongo();
    const attempt = (
        adapter as unknown as {
            _attemptConnect: (mongo: unknown, options: Record<string, unknown>) => Promise<unknown>;
        }
    )._attemptConnect.bind(adapter);
    await attempt(fake, {});
    return fake;
}

describe('MongoAdapter: нормализация host', () => {
    it('добавляет схему mongodb:// к хосту без протокола', async () => {
        const fake = await connectWithHost('localhost:27017');
        expect(fake.__uris[0]).toBe('mongodb://localhost:27017');
    });

    it('сохраняет готовую строку mongodb:// и mongodb+srv://', async () => {
        expect((await connectWithHost('mongodb://db.example:27017')).__uris[0]).toBe(
            'mongodb://db.example:27017',
        );
        expect((await connectWithHost('mongodb+srv://cluster.example')).__uris[0]).toBe(
            'mongodb+srv://cluster.example',
        );
    });
});
