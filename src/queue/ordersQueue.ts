import 'dotenv/config'
import { Queue } from 'bullmq';

export const redisConnection = {
    host: process.env.REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.REDIS_PORT ?? 6379),
};

export const ordersQueue = new Queue('orders', {
    connection: redisConnection,
    defaultJobOptions: {
        attempts: 3,
        backoff: {
            type: 'exponential',
            delay: 1000, // em ms
        },
        removeOnComplete: 100,
        removeOnFail: false
    },
});

export const ordersDlq = new Queue('orders-dlq', {
    connection: redisConnection,
});