import { Worker } from 'bullmq'
import { redisConnection, ordersDlq } from '../queue/ordersQueue'
import { processOrder } from '../repository/ordersRepository'


const worker = new Worker(
    'orders',
    async (job) => {
        const { orderId } = job.data as { orderId: number }
        const finalStatus = await processOrder(orderId)
        return { orderId, finalStatus };
    },
    {
        connection: redisConnection,
        concurrency: 5, // processa até 5 jobs em paralelo 
    }
)

worker.on('completed', (job, result) => {
    console.log(`[Job ${job.id}] Pedido #${result.orderId} -> ${result.finalStatus}`)
})

worker.on('failed', async (job, err) => { //envia a falha definitiva para o DLQ (=Dead Letter Queue (Fila de Mensagens Mortas))
    console.error(`[Job ${job?.id}] Falhou (tentativa ${job?.attemptsMade}):`, err.message)

    if (!job) return
    const maxAttempts = job.opts.attempts ?? 1

    if (job.attemptsMade >= maxAttempts) {//todas as tentativas foram falhas
        await ordersDlq.add('dead-letter', {
            originalJobId: job.id,
            data: job.data,
            error: err.message,
            failedAt: new Date().toISOString(),
        });
        console.error(`[Job ${job.id}] Movido para orders-dlq.`)
    }
})

console.log('Worker de pedidos rodando...')