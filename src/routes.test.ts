/// <reference types="node" />

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { db } from './database/connection';

interface EventRow {
    id: string | number;
    eventname: string;
    price: string | number;
    quantity: number;
}

interface OrderResponse {
    order: {
        id: number;
        event_id: string | number;
        customer_email: string;
        quantity: number;
        status: string;
        idempotency_key: string;
    };
    alreadyExisted: boolean;
}

async function isServerUp(url: string): Promise<boolean> {
    try {
        const res = await fetch(`${url}/events`);
        return res.ok;
    } catch {
        return false;
    }
}

async function startServerProcess(baseUrl: string): Promise<ChildProcess> {
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    const child = spawn(process.execPath, [tsxCli, 'src/main.ts'], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise<void>((resolve, reject) => {
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`Timeout aguardando servidor subir em ${baseUrl}. stderr: ${stderr}`));
        }, 15_000);

        child.stdout?.on('data', (chunk: Buffer) => {
            if (chunk.toString().includes('listen 3000')) {
                clearTimeout(timer);
                resolve();
            }
        });

        child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });

        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Servidor encerrou antes de ficar pronto (code=${code}). stderr: ${stderr}`));
        });
    });

    return child;
}

describe('Catraca API — Testes de Integração HTTP', () => {
    const baseUrl = 'http://127.0.0.1:3000';
    let serverProcess: ChildProcess | null = null;
    const createdEventIds: number[] = [];

    const requestJson = async <T = unknown>(
        routePath: string,
        options?: RequestInit
    ): Promise<{ status: number; body: T }> => {
        const res = await fetch(`${baseUrl}${routePath}`, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...(options?.headers ?? {}),
            },
        });
        const body = (await res.json()) as T;
        return { status: res.status, body };
    };

    const createTestEvent = async (
        name = `Evento Teste ${Date.now()}`,
        price = 100,
        quantity = 10
    ): Promise<EventRow> => {
        const { status, body } = await requestJson<EventRow>('/events', {
            method: 'POST',
            body: JSON.stringify({ name, price, quantity }),
        });
        assert.equal(status, 201);
        createdEventIds.push(Number(body.id));
        return body;
    };

    before(async () => {
        if (!(await isServerUp(baseUrl))) {
            serverProcess = await startServerProcess(baseUrl);
        }
    });

    afterEach(async () => {
        if (createdEventIds.length > 0) {
            await db.query('DELETE FROM orders WHERE event_id = ANY($1::bigint[])', [createdEventIds]);
            await db.query('DELETE FROM events WHERE id = ANY($1::bigint[])', [createdEventIds]);
            createdEventIds.length = 0;
        }
    });

    after(async () => {
        if (serverProcess) {
            await new Promise<void>((resolve) => {
                serverProcess!.once('close', () => resolve());
                serverProcess!.kill();
            });
        }
        await db.end();
    });

    describe('Eventos', () => {
        it('POST /events com dados inválidos (nome curto, só espaços, preço negativo, qtd 0 ou decimal) deve retornar 400', async () => {
            // Arrange
            const invalidPayloads = [
                { name: 'AB', price: 50, quantity: 10 },
                { name: '   ', price: 50, quantity: 10 },
                { name: 'Show Teste', price: -10, quantity: 10 },
                { name: 'Show Teste', price: 50, quantity: 0 },
                { name: 'Show Teste', price: 50, quantity: 1.5 },
            ];

            // Act
            const responses = await Promise.all(
                invalidPayloads.map((payload) =>
                    requestJson('/events', {
                        method: 'POST',
                        body: JSON.stringify(payload),
                    })
                )
            );

            // Assert
            for (const res of responses) {
                assert.equal(res.status, 400);
            }
        });

        it('POST /events gratuito (price=0) e com espaços nas pontas deve salvar trimado com 201', async () => {
            // Arrange
            const payload = { name: '  Workshop Gratuito  ', price: 0, quantity: 5 };

            // Act
            const created = await requestJson<EventRow>('/events', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
            createdEventIds.push(Number(created.body.id));

            // Assert
            assert.equal(created.status, 201);
            assert.equal(created.body.eventname, 'Workshop Gratuito');
            assert.equal(Number(created.body.price), 0);
            assert.equal(created.body.quantity, 5);
        });

        it('POST /events válido + GET /events + GET /events/:id deve retornar 201 e 200 com o evento salvo', async () => {
            // Arrange
            const payload = { name: 'Festival Catraca', price: 120.5, quantity: 15 };

            // Act
            const created = await requestJson<EventRow>('/events', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
            createdEventIds.push(Number(created.body.id));

            const listRes = await requestJson<EventRow[]>('/events');
            const byIdRes = await requestJson<EventRow>(`/events/${created.body.id}`);

            // Assert
            assert.equal(created.status, 201);
            assert.equal(created.body.eventname, payload.name);
            assert.equal(created.body.quantity, payload.quantity);

            assert.equal(listRes.status, 200);
            assert.ok(listRes.body.some((ev) => Number(ev.id) === Number(created.body.id)));

            assert.equal(byIdRes.status, 200);
            assert.equal(Number(byIdRes.body.id), Number(created.body.id));
            assert.equal(byIdRes.body.eventname, payload.name);
        });

        it('evento esgotado (quantity=0) deve sair de GET /events mas continuar disponível em GET /events/:id', async () => {
            // Arrange
            const event = await createTestEvent('Evento Esgota Lista', 50, 1);
            const eventId = Number(event.id);

            const buyRes = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-soldout-list-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'vip@exemplo.com', quantity: 1 }),
            });
            assert.equal(buyRes.status, 201);

            // Act
            const listRes = await requestJson<EventRow[]>('/events');
            const byIdRes = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(listRes.status, 200);
            assert.equal(listRes.body.some((ev) => Number(ev.id) === eventId), false);
            assert.equal(byIdRes.status, 200);
            assert.equal(byIdRes.body.quantity, 0);
        });

        it('GET /events/:id com ID inválido (abc, 0, -5) deve retornar 400 e inexistente (999999) deve retornar 404', async () => {
            // Arrange / Act
            const [abcRes, zeroRes, negRes, notFoundRes] = await Promise.all([
                requestJson('/events/abc'),
                requestJson('/events/0'),
                requestJson('/events/-5'),
                requestJson('/events/999999'),
            ]);

            // Assert
            assert.equal(abcRes.status, 400);
            assert.equal(zeroRes.status, 400);
            assert.equal(negRes.status, 400);
            assert.equal(notFoundRes.status, 404);
        });
    });

    describe('Pedidos', () => {
        it('POST /orders sem header Idempotency-Key ou com espaços deve retornar 400', async () => {
            // Arrange
            const event = await createTestEvent();
            const payload = JSON.stringify({
                eventId: Number(event.id),
                email: 'comprador@exemplo.com',
                quantity: 1,
            });

            // Act
            const withoutHeader = await requestJson('/orders', {
                method: 'POST',
                body: payload,
            });
            const blankHeader = await requestJson('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': '   ' },
                body: payload,
            });

            // Assert
            assert.equal(withoutHeader.status, 400);
            assert.equal(blankHeader.status, 400);
        });

        it('POST /orders com email inválido, quantidade zerada/decimal ou eventId inválido deve retornar 400', async () => {
            // Arrange
            const event = await createTestEvent();
            const validEventId = Number(event.id);
            const invalidPayloads = [
                { eventId: validEventId, email: 'email-invalido', quantity: 1 },
                { eventId: validEventId, email: 'comprador@exemplo.com', quantity: 0 },
                { eventId: validEventId, email: 'comprador@exemplo.com', quantity: 1.5 },
                { eventId: 0, email: 'comprador@exemplo.com', quantity: 1 },
                { eventId: -1, email: 'comprador@exemplo.com', quantity: 1 },
            ];

            // Act
            const responses = await Promise.all(
                invalidPayloads.map((payload, idx) =>
                    requestJson('/orders', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': `key-invalid-${Date.now()}-${idx}` },
                        body: JSON.stringify(payload),
                    })
                )
            );

            // Assert
            for (const res of responses) {
                assert.equal(res.status, 400);
            }
        });

        it('POST /orders com JSON malformado deve cair no middleware de erro (500) sem derrubar o servidor', async () => {
            // Arrange / Act
            const res = await fetch(`${baseUrl}/orders`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Idempotency-Key': `key-bad-json-${Date.now()}`,
                },
                body: '{json-quebrado',
            });
            const body = (await res.json()) as { error?: string };

            // Assert
            assert.equal(res.status, 500);
            assert.equal(body.error, 'Erro interno do servidor');
            const health = await requestJson('/events');
            assert.equal(health.status, 200);
        });

        it('POST /orders para evento inexistente deve retornar 404', async () => {
            // Arrange / Act
            const res = await requestJson('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-404-${Date.now()}` },
                body: JSON.stringify({
                    eventId: 999999,
                    email: 'comprador@exemplo.com',
                    quantity: 1,
                }),
            });

            // Assert
            assert.equal(res.status, 404);
        });

        it('compra válida, compra maior que o saldo e compra com estoque zerado devem retornar 201, 409 e 409 (nunca 404)', async () => {
            // Arrange
            const event = await createTestEvent('Evento Estoque Limitado', 80, 2);
            const eventId = Number(event.id);
            const validKey = `key-valid-${Date.now()}`;

            // Act
            const validPurchase = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': validKey },
                body: JSON.stringify({ eventId, email: 'a@exemplo.com', quantity: 1 }),
            });
            const greaterThanBalance = await requestJson('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-gt-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'b@exemplo.com', quantity: 2 }),
            });
            const drainStock = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-drain-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'c@exemplo.com', quantity: 1 }),
            });
            const zeroStockPurchase = await requestJson('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-zero-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'd@exemplo.com', quantity: 1 }),
            });

            // Assert
            assert.equal(validPurchase.status, 201);
            assert.equal(validPurchase.body.order.idempotency_key, validKey);
            assert.equal(validPurchase.body.alreadyExisted, false);

            assert.equal(greaterThanBalance.status, 409);
            assert.equal(drainStock.status, 201);
            assert.equal(zeroStockPurchase.status, 409);
        });

        it('GET /orders/:id deve retornar 200 com o pedido salvo', async () => {
            // Arrange
            const event = await createTestEvent('Evento Consulta Pedido', 90, 5);
            const eventId = Number(event.id);
            const key = `key-get-order-${Date.now()}`;
            const created = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({ eventId, email: 'consulta@exemplo.com', quantity: 2 }),
            });
            assert.equal(created.status, 201);

            // Act
            const res = await requestJson<OrderResponse['order']>(`/orders/${created.body.order.id}`);

            // Assert
            assert.equal(res.status, 200);
            assert.equal(res.body.id, created.body.order.id);
            assert.equal(Number(res.body.event_id), eventId);
            assert.equal(res.body.customer_email, 'consulta@exemplo.com');
            assert.equal(res.body.quantity, 2);
            assert.equal(res.body.status, 'CONFIRMED');
            assert.equal(res.body.idempotency_key, key);
        });

        it('GET /orders/:id com ID inválido (abc, 0, -5) deve retornar 400 e inexistente (999999) deve retornar 404', async () => {
            // Arrange / Act
            const [abcRes, zeroRes, negRes, notFoundRes] = await Promise.all([
                requestJson<{ error: string }>('/orders/abc'),
                requestJson<{ error: string }>('/orders/0'),
                requestJson<{ error: string }>('/orders/-5'),
                requestJson<{ error: string }>('/orders/999999'),
            ]);

            // Assert
            assert.equal(abcRes.status, 400);
            assert.equal(abcRes.body.error, 'ID inválido.');
            assert.equal(zeroRes.status, 400);
            assert.equal(negRes.status, 400);
            assert.equal(notFoundRes.status, 404);
            assert.equal(notFoundRes.body.error, 'Pedido não encontrado');
        });
    });

    describe('Idempotência', () => {
        it('reenvio sequencial com a mesma Idempotency-Key deve retornar 200, mesmo order.id e manter estoque intacto', async () => {
            // Arrange
            const event = await createTestEvent('Evento Idempotência Seq', 100, 5);
            const eventId = Number(event.id);
            const key = `key-seq-${Date.now()}`;

            // Act
            const first = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({ eventId, email: 'seq@exemplo.com', quantity: 2 }),
            });
            const second = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({ eventId, email: 'seq@exemplo.com', quantity: 2 }),
            });
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(first.status, 201);
            assert.equal(second.status, 200);
            assert.equal(second.body.alreadyExisted, true);
            assert.equal(second.body.order.id, first.body.order.id);
            assert.equal(eventAfter.body.quantity, 3);
        });

        it('reuso da mesma Idempotency-Key com outro eventId retorna 200 com o pedido original sem debitar o segundo evento', async () => {
            // Arrange
            const firstEvent = await createTestEvent('Evento Original', 100, 4);
            const secondEvent = await createTestEvent('Evento Secundário', 100, 4);
            const key = `key-reuse-${Date.now()}`;

            // Act
            const first = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({
                    eventId: Number(firstEvent.id),
                    email: 'reuse@exemplo.com',
                    quantity: 1,
                }),
            });
            const second = await requestJson<OrderResponse>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({
                    eventId: Number(secondEvent.id),
                    email: 'outro@exemplo.com',
                    quantity: 3,
                }),
            });
            const secondEventAfter = await requestJson<EventRow>(`/events/${secondEvent.id}`);

            // Assert
            assert.equal(first.status, 201);
            assert.equal(second.status, 200);
            assert.equal(second.body.alreadyExisted, true);
            assert.equal(second.body.order.id, first.body.order.id);
            assert.equal(secondEventAfter.body.quantity, 4);
        });

        it('5 cliques simultâneos (Promise.all) com a mesma chave devem retornar 1x 201, 4x 200, mesmo order.id e debitar só 1 ingresso', async () => {
            // Arrange
            const event = await createTestEvent('Evento Idempotência Simultânea', 100, 1);
            const eventId = Number(event.id);
            const key = `key-sim-${Date.now()}`;

            // Act
            const responses = await Promise.all(
                Array.from({ length: 5 }, () =>
                    requestJson<OrderResponse>('/orders', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': key },
                        body: JSON.stringify({ eventId, email: 'sim@exemplo.com', quantity: 1 }),
                    })
                )
            );
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            const createdCount = responses.filter((r) => r.status === 201).length;
            const existingCount = responses.filter((r) => r.status === 200).length;
            assert.equal(createdCount, 1);
            assert.equal(existingCount, 4);

            const orderIds = new Set(responses.map((r) => r.body.order.id));
            assert.equal(orderIds.size, 1);
            assert.equal(eventAfter.body.quantity, 0);
        });
    });

    describe('Concorrência', () => {
        it('50 compradores simultâneos disputando 1 ingresso devem resultar em 1x 201, 49x 409, 0x 500 e estoque final 0', async () => {
            // Arrange
            const event = await createTestEvent('Evento Disputa 1 Ingresso', 150, 1);
            const eventId = Number(event.id);
            const runId = Date.now();

            // Act
            const responses = await Promise.all(
                Array.from({ length: 50 }, (_, i) =>
                    requestJson('/orders', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': `conc-1-${runId}-${i}` },
                        body: JSON.stringify({
                            eventId,
                            email: `buyer${i}@exemplo.com`,
                            quantity: 1,
                        }),
                    })
                )
            );
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(responses.filter((r) => r.status === 201).length, 1);
            assert.equal(responses.filter((r) => r.status === 409).length, 49);
            assert.equal(responses.filter((r) => r.status === 500).length, 0);
            assert.equal(eventAfter.body.quantity, 0);
        });

        it('50 compradores simultâneos disputando 5 ingressos devem resultar em 5x 201, 45x 409, 0x 500 e estoque final 0', async () => {
            // Arrange
            const event = await createTestEvent('Evento Disputa 5 Ingressos', 150, 5);
            const eventId = Number(event.id);
            const runId = Date.now();

            // Act
            const responses = await Promise.all(
                Array.from({ length: 50 }, (_, i) =>
                    requestJson('/orders', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': `conc-5-${runId}-${i}` },
                        body: JSON.stringify({
                            eventId,
                            email: `buyer${i}@exemplo.com`,
                            quantity: 1,
                        }),
                    })
                )
            );
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(responses.filter((r) => r.status === 201).length, 5);
            assert.equal(responses.filter((r) => r.status === 409).length, 45);
            assert.equal(responses.filter((r) => r.status === 500).length, 0);
            assert.equal(eventAfter.body.quantity, 0);
        });
    });
});
