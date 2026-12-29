import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import type { PoolClient } from 'pg';
import { db } from './database/connection';
import { createOrder, createPendingOrder, getOrderById, processOrder } from './repository/ordersRepository';
import { withTimeout } from './helper/timeOut';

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

describe('getOrderById', () => {
    it('retorna o pedido encontrado ou null quando não existir', async () => {
        const expectedOrder = { id: 42, event_id: 1, customer_email: 'cliente@exemplo.com', quantity: 2 };
        let call = 0;
        const queryMock = mock.method(db, 'query', async () => {
            call += 1;
            return { rows: call === 1 ? [expectedOrder] : [] };
        });

        const found = await getOrderById(42);
        const missing = await getOrderById(999999);

        assert.equal(queryMock.mock.callCount(), 2);
        const [sql, params] = queryMock.mock.calls[0]?.arguments as unknown as [string, unknown[]];
        assert.match(sql, /SELECT\s+\*\s+FROM\s+orders\s+WHERE\s+id\s*=\s*\$1/i);
        assert.deepEqual(params, [42]);
        assert.deepEqual(found, expectedOrder);
        assert.equal(missing, null);
    });

    it('propaga erro quando o banco de dados falhar', async () => {
        mock.method(db, 'query', async () => {
            throw new Error('database timeout');
        });

        await assert.rejects(() => getOrderById(1), { message: 'database timeout' });
    });
});

describe('createPendingOrder', () => {
    it('deve inserir pedido com status PENDING, parâmetros seguros e retornar alreadyExisted=false', async () => {
        // Arrange
        const createdOrder = {
            id: 1,
            event_id: 10,
            customer_email: 'cliente@exemplo.com',
            quantity: 2,
            status: 'PENDING',
            idempotency_key: 'pending-key-1',
        };
        const queryMock = mock.method(db, 'query', async () => ({
            rows: [createdOrder],
        }));

        // Act
        const result = await createPendingOrder(10, 'cliente@exemplo.com', 2, 'pending-key-1');

        // Assert
        assert.equal(queryMock.mock.callCount(), 1);
        const [sql, params] = queryMock.mock.calls[0]?.arguments as unknown as [string, unknown[]];
        assert.match(sql, /INSERT\s+INTO\s+orders\b/i);
        assert.match(sql, /VALUES\s*\(\s*\$1\s*,\s*\$2\s*,\s*\$3\s*,\s*'PENDING'\s*,\s*\$4\s*\)/i);
        assert.match(sql, /RETURNING\s+\*/i);
        assert.deepEqual(params, [10, 'cliente@exemplo.com', 2, 'pending-key-1']);
        assert.deepEqual(result, { order: createdOrder, alreadyExisted: false });
    });

    it('deve recuperar pedido existente e retornar alreadyExisted=true quando ocorrer conflito 23505', async () => {
        // Arrange
        const existingOrder = {
            id: 2,
            event_id: 10,
            customer_email: 'cliente@exemplo.com',
            quantity: 2,
            status: 'PENDING',
            idempotency_key: 'dup-key',
        };
        const uniqueError = Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
        });

        let callCount = 0;
        const queryMock = mock.method(db, 'query', async () => {
            callCount += 1;
            if (callCount === 1) {
                throw uniqueError;
            }
            return { rows: [existingOrder] };
        });

        // Act
        const result = await createPendingOrder(10, 'cliente@exemplo.com', 2, 'dup-key');

        // Assert
        assert.equal(queryMock.mock.callCount(), 2);
        const [selectSql, selectParams] = queryMock.mock.calls[1]?.arguments as unknown as [
            string,
            unknown[],
        ];
        assert.match(selectSql, /SELECT\s+\*\s+FROM\s+orders\s+WHERE\s+idempotency_key\s*=\s*\$1/i);
        assert.deepEqual(selectParams, ['dup-key']);
        assert.deepEqual(result, { order: existingOrder, alreadyExisted: true });
    });

    it('deve retornar NOT_FOUND quando ocorrer violação de chave estrangeira 23503 (evento inexistente)', async () => {
        // Arrange
        const fkError = Object.assign(new Error('insert or update on table "orders" violates foreign key constraint'), {
            code: '23503',
        });
        const queryMock = mock.method(db, 'query', async () => {
            throw fkError;
        });

        // Act
        const result = await createPendingOrder(999999, 'cliente@exemplo.com', 1, 'fk-key');

        // Assert
        assert.equal(queryMock.mock.callCount(), 1);
        assert.deepEqual(result, { error: 'NOT_FOUND' });
    });

    it('deve propagar erros inesperados do banco de dados', async () => {
        // Arrange
        mock.method(db, 'query', async () => {
            throw new Error('database unavailable');
        });

        // Act & Assert
        await assert.rejects(
            () => createPendingOrder(10, 'cliente@exemplo.com', 1, 'err-key'),
            { message: 'database unavailable' }
        );
    });
});

describe('processOrder', () => {
    it('faz rollback e retorna IGNORED quando o pedido não existe', async () => {
        const controlled = createClient([
            { rows: [] },
            { rows: [] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await processOrder(999);

        assert.equal(result, 'IGNORED');
        assert.match(controlled.queries[0]!.sql, /BEGIN/i);
        assert.match(controlled.queries[1]!.sql, /SELECT\s+\*\s+FROM\s+orders\s+WHERE\s+id\s*=\s*\$1\s+FOR\s+UPDATE/i);
        assert.match(controlled.queries[2]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('faz rollback e retorna o status atual quando o pedido já não está PENDING (idempotência do worker)', async () => {
        const controlled = createClient([
            { rows: [] },
            { rows: [{ id: 10, event_id: 1, quantity: 2, status: 'CONFIRMED' }] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await processOrder(10);

        assert.equal(result, 'CONFIRMED');
        assert.equal(controlled.queries.some(({ sql }) => /^\s*UPDATE\b/i.test(sql)), false);
        assert.match(controlled.queries[2]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('marca pedido como SOLD_OUT e faz commit sem debitar estoque quando saldo for insuficiente ou evento inexistente', async () => {
        const controlled = createClient([
            { rows: [] },
            { rows: [{ id: 11, event_id: 2, quantity: 3, status: 'PENDING' }] },
            { rows: [{ quantity: 2 }] },
            { rows: [] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await processOrder(11);

        assert.equal(result, 'SOLD_OUT');
        assert.equal(controlled.queries.some(({ sql }) => /UPDATE\s+events/i.test(sql)), false);
        assert.match(controlled.queries[3]!.sql, /UPDATE\s+orders\s+SET\s+status\s*=\s*'SOLD_OUT'/i);
        assert.deepEqual(controlled.queries[3]!.params, [11]);
        assert.match(controlled.queries[4]!.sql, /COMMIT/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('debita estoque, marca pedido como CONFIRMED e confirma transação quando há saldo suficiente', async () => {
        const controlled = createClient([
            { rows: [] },
            { rows: [{ id: 12, event_id: 3, quantity: 2, status: 'PENDING' }] },
            { rows: [{ quantity: 5 }] },
            { rows: [] },
            { rows: [] },
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        const result = await processOrder(12);

        assert.equal(result, 'CONFIRMED');
        assert.match(controlled.queries[3]!.sql, /UPDATE\s+events\s+SET\s+quantity\s*=\s*quantity\s*-\s*\$1/i);
        assert.deepEqual(controlled.queries[3]!.params, [2, 3]);
        assert.match(controlled.queries[4]!.sql, /UPDATE\s+orders\s+SET\s+status\s*=\s*'CONFIRMED'/i);
        assert.deepEqual(controlled.queries[4]!.params, [12]);
        assert.match(controlled.queries[5]!.sql, /COMMIT/i);
        assert.equal(controlled.wasReleased(), true);
    });

    it('faz rollback, libera conexão e relança erro inesperado para retry do BullMQ', async () => {
        const controlled = createClient([
            { rows: [] },
            { rows: [{ id: 13, event_id: 4, quantity: 1, status: 'PENDING' }] },
            new Error('db deadlock'),
            { rows: [] },
        ]);
        mock.method(db, 'connect', async () => controlled.client);

        await assert.rejects(() => processOrder(13), { message: 'db deadlock' });
        assert.match(controlled.queries[controlled.queries.length - 1]!.sql, /ROLLBACK/i);
        assert.equal(controlled.wasReleased(), true);
    });
});

describe('withTimeout', () => {
    it('resolve com o valor original quando a promise termina antes do limite', async () => {
        const result = await withTimeout(Promise.resolve('ok'), 100, 'Postgres');
        assert.equal(result, 'ok');
    });

    it('propaga o erro original quando a promise rejeita antes do limite', async () => {
        await assert.rejects(
            () => withTimeout(Promise.reject(new Error('falha direta')), 100, 'Postgres'),
            { message: 'falha direta' }
        );
    });

    it('rejeita com "<label> timeout" quando excede o tempo limite', async () => {
        const neverResolves = new Promise(() => {});
        await assert.rejects(
            () => withTimeout(neverResolves, 20, 'Redis'),
            { message: 'Redis timeout' }
        );
    });
});
