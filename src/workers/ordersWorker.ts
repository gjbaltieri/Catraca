import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'bullmq'
import { workerRedisConnection, ordersDlq } from '../queue/ordersQueue'
import { processOrder } from '../repository/ordersRepository'
import { db } from '../database/connection'

export function createOrdersWorker() {
    const worker = new Worker(
        'orders',
        async (job) => {
            const { orderId } = job.data as { orderId: number }
            const finalStatus = await processOrder(orderId)
            return { orderId, finalStatus }
        },
        {
            connection: workerRedisConnection,
            concurrency: 5, // processa até 5 jobs em paralelo
        }
    )

    worker.on('completed', (job, result) => {
        console.log(`[Job ${job.id}] Pedido #${result.orderId} -> ${result.finalStatus}`)
    })

    worker.on('failed', async (job, err) => { // envia a falha definitiva para o DLQ (=Dead Letter Queue (Fila de Mensagens Mortas))
        console.error(`[Job ${job?.id}] Falhou (tentativa ${job?.attemptsMade}):`, err.message)

        if (!job) return
        const maxAttempts = job.opts.attempts ?? 1

        if (job.attemptsMade >= maxAttempts) { // todas as tentativas foram falhas
            await ordersDlq.add('dead-letter', {
                originalJobId: job.id,
                data: job.data,
                error: err.message,
                failedAt: new Date().toISOString(),
            })
            console.error(`[Job ${job.id}] Movido para orders-dlq.`)
        }
    })

    console.log('Worker de pedidos rodando...')
    return worker
}

const isMainModule =
    process.argv[1] !== undefined &&
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1])

if (isMainModule) {
    const worker = createOrdersWorker()
    let isShuttingDown = false

    async function shutdown(signal: string) {
        if (isShuttingDown) return
        isShuttingDown = true
        console.log(`\nRecebido ${signal}. Aguardando jobs em andamento...`)

        try {
            await worker.close()
            await ordersDlq.close()
            await db.end()
            process.exit(0)
        } catch (err) {
            console.error('Erro ao encerrar Worker:', err)
            process.exit(1)
        }
    }

    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))
}