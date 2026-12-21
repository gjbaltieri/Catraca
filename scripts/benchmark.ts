import { randomUUID } from 'node:crypto';

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const TOTAL_REQUESTS = Number(process.env.BENCH_REQUESTS ?? 200);
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 50);
const TICKETS = Number(process.env.BENCH_TICKETS ?? 25);

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(idx, sorted.length - 1))] ?? 0;
}

async function main() {
    console.log(`\n=== Catraca Benchmark ===`);
    console.log(`Alvo: ${BASE_URL}`);
    console.log(`Requisições: ${TOTAL_REQUESTS} | Concorrência: ${CONCURRENCY} | Ingressos: ${TICKETS}\n`);

    try {
        const ping = await fetch(`${BASE_URL}/events`);
        if (!ping.ok) throw new Error(`HTTP ${ping.status}`);
    } catch (err: any) {
        console.error(`Erro ao conectar em ${BASE_URL}. Certifique-se de que a API ("npm run dev") e o Worker ("npm run worker") estão rodando.`);
        console.error(err?.message ?? err);
        process.exit(1);
    }

    const runId = randomUUID().slice(0, 8);
    const eventRes = await fetch(`${BASE_URL}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            name: `Benchmark Event ${runId}`,
            price: 100,
            quantity: TICKETS,
        }),
    });

    if (!eventRes.ok) {
        console.error('Falha ao criar evento de benchmark:', await eventRes.text());
        process.exit(1);
    }

    const event = (await eventRes.json()) as { id: number | string; quantity: number };
    const eventId = Number(event.id);
    console.log(`Evento criado: #${eventId} (estoque inicial: ${event.quantity})`);

    const latencies: number[] = [];
    const statusCounts: Record<number, number> = {};
    const orderIds: number[] = [];
    let nextIndex = 0;

    const benchStart = performance.now();

    async function runWorker() {
        while (true) {
            const idx = nextIndex++;
            if (idx >= TOTAL_REQUESTS) return;

            const t0 = performance.now();
            const res = await fetch(`${BASE_URL}/orders`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Idempotency-Key': `bench-${runId}-${idx}`,
                },
                body: JSON.stringify({
                    eventId,
                    email: `bench-${idx}@catraca.dev`,
                    quantity: 1,
                }),
            });
            const elapsed = performance.now() - t0;
            latencies.push(elapsed);
            statusCounts[res.status] = (statusCounts[res.status] ?? 0) + 1;

            if (res.status === 202 || res.status === 200) {
                const body = (await res.json()) as { id?: number };
                if (typeof body.id === 'number') {
                    orderIds.push(body.id);
                }
            }
        }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => runWorker()));
    const totalMs = performance.now() - benchStart;

    const sorted = [...latencies].sort((a, b) => a - b);
    const avg = sorted.length > 0 ? sorted.reduce((acc, v) => acc + v, 0) / sorted.length : 0;
    const minLatency = sorted[0] ?? 0;
    const maxLatency = sorted[sorted.length - 1] ?? 0;
    const rps = totalMs > 0 ? (TOTAL_REQUESTS / totalMs) * 1000 : 0;

    console.log(`\n--- Resultados HTTP (POST /orders) ---`);
    console.log(`Tempo total : ${totalMs.toFixed(1)} ms`);
    console.log(`Throughput  : ${rps.toFixed(1)} req/s`);
    console.log(`Latência ms : min=${minLatency.toFixed(1)} | avg=${avg.toFixed(1)} | p50=${percentile(sorted, 50).toFixed(1)} | p95=${percentile(sorted, 95).toFixed(1)} | p99=${percentile(sorted, 99).toFixed(1)} | max=${maxLatency.toFixed(1)}`);
    console.log(`Status HTTP :`, statusCounts);

    if (orderIds.length > 0) {
        console.log(`\nAguardando Worker processar ${orderIds.length} pedidos...`);
        const deadline = Date.now() + 30_000;
        let finalStatuses: Record<string, number> = {};

        while (Date.now() < deadline) {
            const results = await Promise.all(
                orderIds.map(async (id) => {
                    const r = await fetch(`${BASE_URL}/orders/${id}`);
                    const data = (await r.json()) as { status: string };
                    return data.status;
                })
            );

            finalStatuses = {};
            for (const s of results) {
                finalStatuses[s] = (finalStatuses[s] ?? 0) + 1;
            }

            if (!finalStatuses.PENDING) break;
            await new Promise((r) => setTimeout(r, 300));
        }

        const finalEventRes = await fetch(`${BASE_URL}/events/${eventId}`);
        const finalEvent = (await finalEventRes.json()) as { quantity: number };

        console.log(`--- Consistência Pós-Worker ---`);
        console.log(`Pedidos       :`, finalStatuses);
        console.log(`Estoque final : ${finalEvent.quantity} (esperado: ${Math.max(0, TICKETS - (finalStatuses.CONFIRMED ?? 0))})`);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
