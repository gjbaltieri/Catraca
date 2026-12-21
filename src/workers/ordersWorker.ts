import { Worker } from 'bullmq'
import { redisConnection } from '../queue/ordersQueue'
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

worker.on('failed', (job, err) => {
    console.error(`[Job ${job?.id}] Falhou (tentativa ${job?.attemptsMade}):`, err.message)
})

console.log('Worker de pedidos rodando...')