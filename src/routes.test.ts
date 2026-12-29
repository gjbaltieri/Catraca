/// <reference types="node" />

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { db } from './database/connection';
import { ordersDlq, ordersQueue } from './queue/ordersQueue';

interface EventRow {
    id: string | number;
    eventname: string;
    price: string | number;
    quantity: number;
}

interface OrderRow {
    id: number;
    event_id: string | number;
    customer_email: string;
    quantity: number;
    status: 'PENDING' | 'CONFIRMED' | 'SOLD_OUT';
    idempotency_key: string;
}

async function startServerProcess(
    envOverrides?: NodeJS.ProcessEnv
): Promise<{ child: ChildProcess; baseUrl: string }> {
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    const bootstrap = `
import http from 'node:http';
const origListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
    if (args[0] === 3000) args[0] = 0;
    const srv = origListen.apply(this, args);
    srv.once('listening', () => {
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
            console.log('TEST_SERVER_PORT:' + addr.port);
        }
    });
    return srv;
};
import('./src/main.ts').catch((err) => {
    console.error(err);
    process.exit(1);
});
`;
    const child = spawn(process.execPath, [tsxCli, '-e', bootstrap], {
        cwd: process.cwd(),
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    const port = await new Promise<number>((resolve, reject) => {
        let stderr = '';
        let stdoutBuf = '';
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`Timeout aguardando servidor HTTP iniciar. stderr: ${stderr}`));
        }, 15_000);

        child.stdout?.on('data', (chunk: Buffer) => {
            stdoutBuf += chunk.toString();
            const match = stdoutBuf.match(/TEST_SERVER_PORT:(\d+)/);
            if (match) {
                clearTimeout(timer);
                resolve(Number(match[1]));
            }
        });

        child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });

        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Servidor HTTP encerrou antes de ficar pronto (code=${code}). stderr: ${stderr}`));
        });
    });

    return { child, baseUrl: `http://127.0.0.1:${port}` };
}

async function startNodeProcess(scriptPath: string, readyText: string, label: string): Promise<ChildProcess> {
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    const child = spawn(process.execPath, [tsxCli, scriptPath], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise<void>((resolve, reject) => {
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`Timeout aguardando ${label} iniciar. stderr: ${stderr}`));
        }, 15_000);

        child.stdout?.on('data', (chunk: Buffer) => {
            if (chunk.toString().includes(readyText)) {
                clearTimeout(timer);
                resolve();
            }
        });

        child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });

        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`${label} encerrou antes de ficar pronto (code=${code}). stderr: ${stderr}`));
        });
    });

    return child;
}

async function stopProcess(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
        child.kill();
    });
}

describe('Catraca API — Testes de Integração HTTP + Fila/Worker', () => {
    let baseUrl = '';
    let serverProcess: ChildProcess | null = null;
    let workerProcess: ChildProcess | null = null;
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

    const waitForOrderSettled = async (orderId: number, timeoutMs = 30_000): Promise<OrderRow> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const { status, body } = await requestJson<OrderRow>(`/orders/${orderId}`);
            if (status === 200 && body.status !== 'PENDING') {
                return body;
            }
            await sleep(100);
        }
        throw new Error(`Timeout aguardando pedido #${orderId} sair de PENDING`);
    };

    before(async () => {
        const started = await startServerProcess();
        serverProcess = started.child;
        baseUrl = started.baseUrl;

        workerProcess = await startNodeProcess(
            'src/workers/ordersWorker.ts',
            'Worker de pedidos rodando...',
            'worker BullMQ'
        );
    });

    afterEach(async () => {
        if (createdEventIds.length > 0) {
            await db.query('DELETE FROM orders WHERE event_id = ANY($1::bigint[])', [createdEventIds]);
            await db.query('DELETE FROM events WHERE id = ANY($1::bigint[])', [createdEventIds]);
            createdEventIds.length = 0;
        }
    });

    after(async () => {
        await stopProcess(workerProcess);
        await stopProcess(serverProcess);
        await ordersQueue.close();
        await ordersDlq.close();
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

        it('evento esgotado após worker processar (quantity=0) deve sair de GET /events mas continuar disponível em GET /events/:id', async () => {
            // Arrange
            const event = await createTestEvent('Evento Esgota Lista', 50, 1);
            const eventId = Number(event.id);

            const buyRes = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-soldout-list-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'vip@exemplo.com', quantity: 1 }),
            });
            assert.equal(buyRes.status, 202);
            const settled = await waitForOrderSettled(buyRes.body.id);
            assert.equal(settled.status, 'CONFIRMED');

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

        it('POST /orders enfileira como PENDING (202) e worker finaliza como CONFIRMED ou SOLD_OUT para compra > saldo e estoque zerado', async () => {
            // Arrange
            const event = await createTestEvent('Evento Estoque Limitado', 80, 2);
            const eventId = Number(event.id);
            const validKey = `key-valid-${Date.now()}`;

            // Act 1: compra válida (1 de 2)
            const validPurchase = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': validKey },
                body: JSON.stringify({ eventId, email: 'a@exemplo.com', quantity: 1 }),
            });
            assert.equal(validPurchase.status, 202);
            assert.equal(validPurchase.body.status, 'PENDING');
            assert.equal(validPurchase.body.idempotency_key, validKey);
            const validSettled = await waitForOrderSettled(validPurchase.body.id);
            assert.equal(validSettled.status, 'CONFIRMED');

            // Act 2: compra maior que o saldo (2 quando resta 1) -> aceita 202 PENDING e worker marca SOLD_OUT
            const greaterThanBalance = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-gt-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'b@exemplo.com', quantity: 2 }),
            });
            assert.equal(greaterThanBalance.status, 202);
            const gtSettled = await waitForOrderSettled(greaterThanBalance.body.id);
            assert.equal(gtSettled.status, 'SOLD_OUT');

            // Act 3: compra que zera o estoque restante (1 de 1) -> CONFIRMED
            const drainStock = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-drain-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'c@exemplo.com', quantity: 1 }),
            });
            assert.equal(drainStock.status, 202);
            const drainSettled = await waitForOrderSettled(drainStock.body.id);
            assert.equal(drainSettled.status, 'CONFIRMED');

            // Act 4: compra com estoque zerado -> aceita 202 PENDING e worker marca SOLD_OUT
            const zeroStockPurchase = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': `key-zero-${Date.now()}` },
                body: JSON.stringify({ eventId, email: 'd@exemplo.com', quantity: 1 }),
            });
            assert.equal(zeroStockPurchase.status, 202);
            const zeroSettled = await waitForOrderSettled(zeroStockPurchase.body.id);
            assert.equal(zeroSettled.status, 'SOLD_OUT');

            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);
            assert.equal(eventAfter.body.quantity, 0);
        });

        it('GET /orders/:id deve retornar 200 com o pedido salvo e atualizado para CONFIRMED após o worker', async () => {
            // Arrange
            const event = await createTestEvent('Evento Consulta Pedido', 90, 5);
            const eventId = Number(event.id);
            const key = `key-get-order-${Date.now()}`;
            const created = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({ eventId, email: 'consulta@exemplo.com', quantity: 2 }),
            });
            assert.equal(created.status, 202);

            // Act
            const settled = await waitForOrderSettled(created.body.id);
            const res = await requestJson<OrderRow>(`/orders/${created.body.id}`);

            // Assert
            assert.equal(res.status, 200);
            assert.equal(res.body.id, created.body.id);
            assert.equal(Number(res.body.event_id), eventId);
            assert.equal(res.body.customer_email, 'consulta@exemplo.com');
            assert.equal(res.body.quantity, 2);
            assert.equal(settled.status, 'CONFIRMED');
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
        it('reenvio sequencial com a mesma Idempotency-Key deve retornar 200, mesmo id e debitar o estoque só uma vez', async () => {
            // Arrange
            const event = await createTestEvent('Evento Idempotência Seq', 100, 5);
            const eventId = Number(event.id);
            const key = `key-seq-${Date.now()}`;

            // Act
            const first = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({ eventId, email: 'seq@exemplo.com', quantity: 2 }),
            });
            const second = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({ eventId, email: 'seq@exemplo.com', quantity: 2 }),
            });
            const settled = await waitForOrderSettled(first.body.id);
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(first.status, 202);
            assert.equal(second.status, 200);
            assert.equal(second.body.id, first.body.id);
            assert.equal(settled.status, 'CONFIRMED');
            assert.equal(eventAfter.body.quantity, 3);
        });

        it('reuso da mesma Idempotency-Key com outro eventId retorna 200 com o pedido original sem debitar o segundo evento', async () => {
            // Arrange
            const firstEvent = await createTestEvent('Evento Original', 100, 4);
            const secondEvent = await createTestEvent('Evento Secundário', 100, 4);
            const key = `key-reuse-${Date.now()}`;

            // Act
            const first = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({
                    eventId: Number(firstEvent.id),
                    email: 'reuse@exemplo.com',
                    quantity: 1,
                }),
            });
            const second = await requestJson<OrderRow>('/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': key },
                body: JSON.stringify({
                    eventId: Number(secondEvent.id),
                    email: 'outro@exemplo.com',
                    quantity: 3,
                }),
            });
            await waitForOrderSettled(first.body.id);
            const secondEventAfter = await requestJson<EventRow>(`/events/${secondEvent.id}`);

            // Assert
            assert.equal(first.status, 202);
            assert.equal(second.status, 200);
            assert.equal(second.body.id, first.body.id);
            assert.equal(secondEventAfter.body.quantity, 4);
        });

        it('5 cliques simultâneos (Promise.all) com a mesma chave devem retornar 1x 202, 4x 200, mesmo id e debitar só 1 ingresso', async () => {
            // Arrange
            const event = await createTestEvent('Evento Idempotência Simultânea', 100, 1);
            const eventId = Number(event.id);
            const key = `key-sim-${Date.now()}`;

            // Act
            const responses = await Promise.all(
                Array.from({ length: 5 }, () =>
                    requestJson<OrderRow>('/orders', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': key },
                        body: JSON.stringify({ eventId, email: 'sim@exemplo.com', quantity: 1 }),
                    })
                )
            );
            const orderIds = [...new Set(responses.map((r) => r.body.id))];
            assert.equal(orderIds.length, 1);

            const settled = await waitForOrderSettled(orderIds[0]!);
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(responses.filter((r) => r.status === 202).length, 1);
            assert.equal(responses.filter((r) => r.status === 200).length, 4);
            assert.equal(settled.status, 'CONFIRMED');
            assert.equal(eventAfter.body.quantity, 0);
        });
    });

    describe('Concorrência', () => {
        it('50 compradores simultâneos disputando 1 ingresso devem enfileirar 50x 202 (0x 500) e worker deve finalizar com 1x CONFIRMED, 49x SOLD_OUT e estoque final 0', async () => {
            // Arrange
            const event = await createTestEvent('Evento Disputa 1 Ingresso', 150, 1);
            const eventId = Number(event.id);
            const runId = Date.now();

            // Act
            const responses = await Promise.all(
                Array.from({ length: 50 }, (_, i) =>
                    requestJson<OrderRow>('/orders', {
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
            assert.equal(responses.filter((r) => r.status === 202).length, 50);
            assert.equal(responses.filter((r) => r.status === 500).length, 0);

            const settledOrders = await Promise.all(
                responses.map((r) => waitForOrderSettled(r.body.id, 90_000))
            );
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(settledOrders.filter((o) => o.status === 'CONFIRMED').length, 1);
            assert.equal(settledOrders.filter((o) => o.status === 'SOLD_OUT').length, 49);
            assert.equal(eventAfter.body.quantity, 0);
        });

        it('50 compradores simultâneos disputando 5 ingressos devem enfileirar 50x 202 (0x 500) e worker deve finalizar com 5x CONFIRMED, 45x SOLD_OUT e estoque final 0', async () => {
            // Arrange
            const event = await createTestEvent('Evento Disputa 5 Ingressos', 150, 5);
            const eventId = Number(event.id);
            const runId = Date.now();

            // Act
            const responses = await Promise.all(
                Array.from({ length: 50 }, (_, i) =>
                    requestJson<OrderRow>('/orders', {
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
            assert.equal(responses.filter((r) => r.status === 202).length, 50);
            assert.equal(responses.filter((r) => r.status === 500).length, 0);

            const settledOrders = await Promise.all(
                responses.map((r) => waitForOrderSettled(r.body.id, 90_000))
            );
            const eventAfter = await requestJson<EventRow>(`/events/${eventId}`);

            // Assert
            assert.equal(settledOrders.filter((o) => o.status === 'CONFIRMED').length, 5);
            assert.equal(settledOrders.filter((o) => o.status === 'SOLD_OUT').length, 45);
            assert.equal(eventAfter.body.quantity, 0);
        });
    });

    describe('DLQ (Dead Letter Queue)', () => {
        interface DlqJobResponse {
            id?: string;
            name: string;
            data: {
                originalJobId?: string;
                data?: { orderId?: number };
                error?: string;
                failedAt?: string;
            };
        }

        it('ordersQueue deve estar configurada com 3 tentativas, backoff exponencial e fila orders-dlq', () => {
            // Arrange / Act / Assert
            assert.equal(ordersQueue.name, 'orders');
            assert.equal(ordersDlq.name, 'orders-dlq');
            assert.deepEqual(ordersQueue.opts.defaultJobOptions, {
                attempts: 3,
                backoff: {
                    type: 'exponential',
                    delay: 1000,
                },
                removeOnComplete: 100,
                removeOnFail: false,
            });
        });

        it('GET /dlq deve retornar 200 listando jobs em espera na fila orders-dlq', async () => {
            // Arrange
            const payload = {
                originalJobId: `test-dlq-${Date.now()}`,
                data: { orderId: 12345 },
                error: 'Erro simulado de infraestrutura',
                failedAt: new Date().toISOString(),
            };
            const addedJob = await ordersDlq.add('dead-letter', payload);

            try {
                // Act
                const res = await requestJson<DlqJobResponse[]>('/dlq');

                // Assert
                assert.equal(res.status, 200);
                assert.ok(Array.isArray(res.body));
                const found = res.body.find((job) => job.id === addedJob.id);
                assert.ok(found, 'Job da DLQ deveria aparecer em GET /dlq');
                assert.equal(found.name, 'dead-letter');
                assert.deepEqual(found.data, payload);
            } finally {
                await addedJob.remove();
            }
        });

        it('worker deve retentar job com falha definitiva e enviá-lo para orders-dlq ao esgotar as tentativas', async () => {
            // Arrange: orderId fora da faixa INTEGER (32 bits) provoca erro no PostgreSQL e aciona retry -> DLQ
            const invalidIntOrderId = 9_999_999_999_999;
            const jobId = `dlq-e2e-${Date.now()}`;
            const queuedJob = await ordersQueue.add(
                'process-order',
                { orderId: invalidIntOrderId },
                {
                    jobId,
                    attempts: 2,
                    backoff: { type: 'fixed', delay: 50 },
                }
            );

            let dlqEntry: DlqJobResponse | undefined;
            try {
                // Act: aguarda o worker esgotar as 2 tentativas e mover o job para orders-dlq
                const deadline = Date.now() + 15_000;
                while (Date.now() < deadline) {
                    const res = await requestJson<DlqJobResponse[]>('/dlq');
                    assert.equal(res.status, 200);
                    dlqEntry = res.body.find((item) => item.data?.originalJobId === jobId);
                    if (dlqEntry) break;
                    await sleep(100);
                }

                // Assert
                assert.ok(dlqEntry, 'Job deveria ter sido movido para orders-dlq após esgotar tentativas');
                assert.equal(dlqEntry.name, 'dead-letter');
                assert.equal(dlqEntry.data.originalJobId, jobId);
                assert.equal(dlqEntry.data.data?.orderId, invalidIntOrderId);
                assert.ok(dlqEntry.data.error && dlqEntry.data.error.length > 0);
                assert.ok(!Number.isNaN(Date.parse(dlqEntry.data.failedAt ?? '')));

                const freshQueuedJob = await ordersQueue.getJob(jobId);
                assert.equal(freshQueuedJob?.attemptsMade, 2);
            } finally {
                await queuedJob.remove().catch(() => { });
                if (dlqEntry?.id) {
                    const dlqJob = await ordersDlq.getJob(dlqEntry.id);
                    await dlqJob?.remove().catch(() => { });
                }
            }
        });
    });

    describe('Healthcheck (/health)', () => {
        interface HealthResponse {
            status: 'ok' | 'degraded';
            postgres: 'up' | 'down';
            redis: 'up' | 'down';
            timestamp: string;
        }

        it('GET /health deve retornar 200 com status ok quando PostgreSQL e Redis estiverem ativos', async () => {
            // Arrange / Act
            const res = await requestJson<HealthResponse>('/health');

            // Assert
            assert.equal(res.status, 200);
            assert.equal(res.body.status, 'ok');
            assert.equal(res.body.postgres, 'up');
            assert.equal(res.body.redis, 'up');
            assert.ok(!Number.isNaN(Date.parse(res.body.timestamp)));
        });

        it('GET /health deve retornar 503 degraded (postgres=down) quando PostgreSQL estiver indisponível (conexão recusada)', async () => {
            // Arrange
            const isolated = await startServerProcess({
                DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:59999/catraca',
            });

            try {
                // Act
                const res = await fetch(`${isolated.baseUrl}/health`);
                const body = (await res.json()) as HealthResponse;

                // Assert
                assert.equal(res.status, 503);
                assert.equal(body.status, 'degraded');
                assert.equal(body.postgres, 'down');
                assert.equal(body.redis, 'up');
                assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
            } finally {
                await stopProcess(isolated.child);
            }
        });

        it('GET /health deve retornar 503 degraded (postgres=down) por timeout quando PostgreSQL aceitar conexão e não responder', async () => {
            // Arrange: servidor TCP que aceita a conexão e fica em silêncio (sem handshake)
            const sockets = new Set<net.Socket>();
            const hangingServer = net.createServer((socket) => {
                sockets.add(socket);
                socket.on('error', () => { });
                socket.on('close', () => sockets.delete(socket));
            });
            await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
            const { port } = hangingServer.address() as net.AddressInfo;

            const isolated = await startServerProcess({
                DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/catraca`,
            });

            try {
                // Act
                const startedAt = performance.now();
                const res = await fetch(`${isolated.baseUrl}/health`);
                const elapsed = performance.now() - startedAt;
                const body = (await res.json()) as HealthResponse;

                // Assert
                assert.equal(res.status, 503);
                assert.equal(body.status, 'degraded');
                assert.equal(body.postgres, 'down');
                assert.equal(body.redis, 'up');
                assert.ok(elapsed >= 1900 && elapsed < 5000, `Esperado timeout próximo de 2000ms, levou ${elapsed.toFixed(0)}ms`);
                assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
            } finally {
                await stopProcess(isolated.child);
                for (const s of sockets) s.destroy();
                await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
            }
        });

        it('GET /health deve retornar 503 degraded (redis=down) quando Redis estiver indisponível (timeout)', async () => {
            // Arrange
            const isolated = await startServerProcess({
                REDIS_HOST: '127.0.0.1',
                REDIS_PORT: '59999',
            });

            try {
                // Act
                const res = await fetch(`${isolated.baseUrl}/health`);
                const body = (await res.json()) as HealthResponse;

                // Assert
                assert.equal(res.status, 503);
                assert.equal(body.status, 'degraded');
                assert.equal(body.postgres, 'up');
                assert.equal(body.redis, 'down');
                assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
            } finally {
                await stopProcess(isolated.child);
            }
        });
    });
});
