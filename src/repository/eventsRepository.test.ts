/// <reference types="node" />

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { db } from '../database/connection';
import { createEvent, getEventById, getEvents } from './eventsRepository';

describe('eventsRepository', () => {
    afterEach(() => {
        mock.restoreAll();
    });

    it('createEvent deve inserir evento com parâmetros seguros e retornar o registro criado', async () => {
        // Arrange
        const expectedRow = {
            id: 1,
            eventname: 'Show Catraca',
            created_at: new Date('2026-12-19T12:00:00.000Z'),
            price: '100.00',
            quantity: 10,
        };
        const queryMock = mock.method(db, 'query', async () => ({ rows: [expectedRow] }));

        // Act
        const result = await createEvent('Show Catraca', 100, 10);

        // Assert
        assert.equal(queryMock.mock.callCount(), 1);
        const [sql, params] = queryMock.mock.calls[0]?.arguments as unknown as [string, unknown[]];
        assert.match(sql, /INSERT\s+INTO\s+events\s*\(\s*eventName\s*,\s*price\s*,\s*quantity\s*\)/i);
        assert.deepEqual(params, ['Show Catraca', 100, 10]);
        assert.deepEqual(result, expectedRow);
    });

    it('getEvents deve filtrar eventos com quantity > 0 por padrão e ordenar por created_at ASC', async () => {
        // Arrange
        const rows = [{ id: 1, eventname: 'Evento A', quantity: 5 }];
        const queryMock = mock.method(db, 'query', async () => ({ rows }));

        // Act
        const result = await getEvents();

        // Assert
        const [sql, params] = queryMock.mock.calls[0]?.arguments as unknown as [string, unknown[]];
        assert.match(sql, /WHERE\s+quantity\s*>\s*\$1\s+ORDER\s+BY\s+created_at\s+ASC/i);
        assert.deepEqual(params, [0]);
        assert.deepEqual(result, rows);
    });

    it('getEvents deve aceitar minQuantity customizado', async () => {
        // Arrange
        const queryMock = mock.method(db, 'query', async () => ({ rows: [] }));

        // Act
        const result = await getEvents(10);

        // Assert
        const [, params] = queryMock.mock.calls[0]?.arguments as unknown as [string, unknown[]];
        assert.deepEqual(params, [10]);
        assert.deepEqual(result, []);
    });

    it('getEventById deve retornar o evento encontrado ou null quando não existir', async () => {
        // Arrange
        const expected = { id: 7, eventname: 'Evento 7', quantity: 0 };
        let call = 0;
        mock.method(db, 'query', async () => {
            call += 1;
            return { rows: call === 1 ? [expected] : [] };
        });

        // Act
        const found = await getEventById(7);
        const missing = await getEventById(999);

        // Assert
        assert.deepEqual(found, expected);
        assert.equal(missing, null);
    });

    it('deve propagar erro quando o banco de dados falhar', async () => {
        // Arrange
        mock.method(db, 'query', async () => {
            throw new Error('connection timeout');
        });

        // Act & Assert
        await assert.rejects(() => getEvents(), { message: 'connection timeout' });
        await assert.rejects(() => getEventById(1), { message: 'connection timeout' });
        await assert.rejects(() => createEvent('Show', 10, 1), { message: 'connection timeout' });
    });
});
