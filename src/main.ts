import express from 'express';
import type { Request, Response, NextFunction } from 'express'
import * as z from "zod";
import { createEvent, getEventById, getEvents } from './repository/eventsRepository'
import { createPendingOrder, getOrderById } from './repository/ordersRepository';
import { ordersDlq, ordersQueue } from './queue/ordersQueue';
import path from 'path';

import fs from 'node:fs'


const app = express()
const publicPath = path.join(import.meta.dirname, '..', 'public')

app.use(express.static(publicPath))
app.use(express.json())


const createEventSchema = z.object({
    name: z.string().trim().min(3),
    price: z.number().min(0),
    quantity: z.number().int().min(1)
});
const idSchema = z.coerce.number().int().positive()
const createOrderSchema = z.object({
    eventId: z.number().int().positive(),
    email: z.email(),
    quantity: z.number().int().positive()
})

app.use(express.json())

app.post('/events', async (req, res) => {

    const result = createEventSchema.safeParse(req.body);
    if (!result.success) {
        return res.status(400).json({ error: result.error.issues })
    }
    const event = await createEvent(result.data.name, result.data.price, result.data.quantity)
    return res.status(201).json(event)


})

app.get('/events', async (req, res) => {
    const events = await getEvents()
    return res.status(200).json(events)
})

app.get('/events/:id', async (req, res) => {
    const result = idSchema.safeParse(req.params.id)
    if (!result.success) {
        return res.status(400).json({ error: 'ID inválido.' })
    }
    const event = await getEventById(result.data)
    if (!event) {
        return res.status(404).json({ error: 'Evento não encontrado' })
    }
    return res.status(200).json(event)
})

app.post('/orders', async (req, res) => {
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    if (!idempotencyKey) {
        return res.status(400).json({ error: 'Header Idempotency-Key é obrigatório' });
    }

    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues });
    }

    const { eventId, email, quantity } = parsed.data;
    const result = await createPendingOrder(eventId, email, quantity, idempotencyKey);

    if ('error' in result) {
        return res.status(404).json({ error: 'Evento não encontrado' });
    }

    if (result.alreadyExisted) {
        return res.status(200).json(result.order);
    }

    await ordersQueue.add(
        'process-order',
        { orderId: result.order.id },
        { jobId: `order-${result.order.id}` }
    );

    return res.status(202).json(result.order);
});

app.get('/orders/:id', async (req, res) => {
    const result = idSchema.safeParse(req.params.id)
    if (!result.success) {
        return res.status(400).json({ error: 'ID inválido.' })
    }
    const event = await getOrderById(result.data)
    if (!event) {
        return res.status(404).json({ error: 'Pedido não encontrado' })
    }
    return res.status(200).json(event)
})

app.get('/dlq', async (_req, res) => {
    const jobs = await ordersDlq.getJobs(['waiting', 'delayed', 'failed']);
    return res.status(200).json(
        jobs.map((job) => ({
            id: job.id,
            name: job.name,
            data: job.data,
        }))
    );
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    return res.status(500).json({ error: 'Erro interno do servidor' });
});


const PORT = Number(process.env.PORT ?? 3000);

app.listen(PORT, () => {
    console.log(`listen ${PORT}`)
})