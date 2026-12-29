import 'dotenv/config'
import { Queue } from 'bullmq'

function buildRedisConnection() {
    if (process.env.REDIS_URL) {
        const url = new URL(process.env.REDIS_URL)
        return {
            host: url.hostname,
            port: Number(url.port || 6379),
            username: url.username ? decodeURIComponent(url.username) : undefined,
            password: url.password ? decodeURIComponent(url.password) : undefined,
            ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
        }
    }

    return {
        host: process.env.REDIS_HOST ?? '127.0.0.1',
        port: Number(process.env.REDIS_PORT ?? 6379),
    }
}

export const redisConnection = {
    ...buildRedisConnection(),
    maxRetriesPerRequest: 3,
}

export const workerRedisConnection = {
    ...buildRedisConnection(),
    maxRetriesPerRequest: null,
}

export const ordersQueue = new Queue('orders', {
    connection: redisConnection,
    defaultJobOptions: {
        attempts: 3,
        backoff: {
            type: 'exponential',
            delay: 1000, // em ms
        },
        removeOnComplete: 100,
        removeOnFail: false,
    },
})

export const ordersDlq = new Queue('orders-dlq', {
    connection: redisConnection,
})