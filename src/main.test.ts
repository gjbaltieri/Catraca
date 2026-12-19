import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import type { PoolClient } from 'pg';
import { db } from './database/connection';
import { createOrder } from './repository/ordersRepository';

type QueryResult = { rows: Record<string, unknown>[] };
type QueryStep = QueryResult | Error;

function createClient(steps: QueryStep[]) {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    let released = false;

    const client = {
        async query(sql: string, params?: unknown[]) {
            queries.push(params === undefined ? { sql } : { sql, params });
            const step = steps.shift();
            if (step instanceof Error) throw step;
            return step ?? { rows: [] };
        },
        release() {
            released = true;
        },
    } as unknown as PoolClient;

    return {
        client,
        queries,
        wasReleased: () => released,
    };
}

afterEach(() => {
    mock.restoreAll();
});

describe('createOrder', () => {
    it('retorna o pedido existente sem abrir transação para uma chave já processada', async () => {
        const existingOrder = { id: 10, idempotency_key: 'order-10' };
        const poolQuery = mock.method(db, 'query', async () => ({ rows: [existingOrder] }));
        const connect = mock.method(db, 'connect');

        const result = await createOrder(1, 'cliente@exemplo.com', 2, 'order-10');

        assert.deepEqual(result, { order: existingOrder, alreadyExisted: true });
        assert.equal(poolQuery.mock.callCount(), 1);
        assert.equal(connect.mock.callCount(), 0);
    });

    it('faz rollback e retorna NOT_FOUND quando o evento não existe', async () => {
        mock.method(db, 'query', async () => ({ rows: [] }));
        const controlled = createClient([
            { rows: [] },
            { rows: [] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await createOrder(999, 'cliente@exemplo.com', 1, 'missing-event');

        assert.deepEqual(result, { error: 'NOT_FOUND' });
        assert.match(controlled.queries[0]!.sql, /BEGIN/i);
        assert.match(controlled.queries[1]!.sql, /FOR UPDATE/i);
        assert.match(controlled.queries[2]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('reconhece dentro da transação um pedido concorrente com a mesma chave', async () => {
        const existingOrder = { id: 11, idempotency_key: 'concurrent-key' };
        mock.method(db, 'query', async () => ({ rows: [] }));
        const controlled = createClient([
            { rows: [] },
            { rows: [{ quantity: 0 }] },
            { rows: [existingOrder] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await createOrder(1, 'cliente@exemplo.com', 2, 'concurrent-key');

        assert.deepEqual(result, { order: existingOrder, alreadyExisted: true });
        assert.match(controlled.queries[2]!.sql, /idempotency_key/i);
        assert.match(controlled.queries[3]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('faz rollback e retorna SOLD_OUT sem reduzir estoque insuficiente', async () => {
        mock.method(db, 'query', async () => ({ rows: [] }));
        const controlled = createClient([
            { rows: [] },
            { rows: [{ quantity: 1 }] },
            { rows: [] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await createOrder(1, 'cliente@exemplo.com', 2, 'sold-out');

        assert.deepEqual(result, { error: 'SOLD_OUT' });
        assert.equal(controlled.queries.some(({ sql }) => /UPDATE events/i.test(sql)), false);
        assert.match(controlled.queries[controlled.queries.length - 1]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('reduz o estoque, cria o pedido e confirma a transação', async () => {
        const createdOrder = { id: 12, event_id: 1, quantity: 2 };
        mock.method(db, 'query', async () => ({ rows: [] }));
        const controlled = createClient([
            { rows: [] },
            { rows: [{ quantity: 5 }] },
            { rows: [] },
            { rows: [] },
            { rows: [createdOrder] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await createOrder(1, 'cliente@exemplo.com', 2, 'new-order');

        assert.deepEqual(result, { order: createdOrder, alreadyExisted: false });
        assert.match(controlled.queries[3]!.sql, /UPDATE events/i);
        assert.deepEqual(controlled.queries[3]!.params, [2, 1]);
        assert.match(controlled.queries[4]!.sql, /INSERT INTO orders/i);
        assert.match(controlled.queries[5]!.sql, /COMMIT/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('faz rollback, libera a conexão e propaga erros inesperados', async () => {
        mock.method(db, 'query', async () => ({ rows: [] }));
        const databaseError = new Error('database unavailable');
        const controlled = createClient([
            { rows: [] },
            { rows: [{ quantity: 5 }] },
            { rows: [] },
            databaseError,
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        await assert.rejects(
            () => createOrder(1, 'cliente@exemplo.com', 1, 'database-error'),
            { message: 'database unavailable' },
        );

        assert.match(controlled.queries[controlled.queries.length - 1]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('recupera o pedido existente após conflito de chave única', async () => {
        const existingOrder = { id: 13, idempotency_key: 'unique-conflict' };
        let poolCalls = 0;
        mock.method(db, 'query', async () => {
            poolCalls += 1;
            return { rows: poolCalls === 1 ? [] : [existingOrder] };
        });
        const uniqueError = Object.assign(new Error('duplicate key'), { code: '23505' });
        const controlled = createClient([
            { rows: [] },
            { rows: [{ quantity: 5 }] },
            { rows: [] },
            { rows: [] },
            uniqueError,
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await createOrder(1, 'cliente@exemplo.com', 1, 'unique-conflict');

        assert.deepEqual(result, { order: existingOrder, alreadyExisted: true });
        assert.match(controlled.queries[controlled.queries.length - 1]!.sql, /ROLLBACK/i);
        assert.equal(poolCalls, 2);
        assert.equal(controlled.wasReleased(), true);
    });
});
