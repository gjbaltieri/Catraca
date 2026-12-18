import express from 'express';
import type { Request, Response, NextFunction } from 'express'
import * as z from "zod";
import { createEvent, getEventById, getEvents } from './repository/eventsRepository'

const app = express()
const createEventSchema = z.object({
    name: z.string().trim().min(3),
    price: z.number().min(0),
    quantity: z.number().int().min(1)
});
const eventIdSchema = z.coerce.number().int().positive()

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
    const result = eventIdSchema.safeParse(req.params.id)
    if (!result.success) {
        return res.status(400).json({ error: 'ID inválido.' })
    }
    const event = await getEventById(result.data)
    if (!event) {
        return res.status(404).json({ error: 'Evento não encontrado' })
    }
    return res.status(200).json(event)


})

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    return res.status(500).json({ error: 'Erro interno do servidor' });
});

app.listen(3000, () => {
    console.log('listen 3000')
})