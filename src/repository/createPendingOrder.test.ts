/// <reference types="node" />

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { db } from '../database/connection';
import { createPendingOrder } from './ordersRepository';

describe('createPendingOrder', () => {
    afterEach(() => {
        mock.restoreAll();
    });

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
