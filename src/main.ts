import express from 'express'
import * as z from "zod";
import { createEvent } from './repository/eventsRepository'

const app = express()
const createEventSchema = z.object({
    name: z.string().trim().min(5),
    price: z.number().min(0),
    quantity: z.number().int().min(0)
});
app.use(express.json())

app.post('/events', async (req, res) => {

    const result = createEventSchema.safeParse(req.body);
    if (!result.success) {
        return res.status(400).json({ error: result.error.issues })
    }
    await createEvent(result.data.name, result.data.price, result.data.quantity)
    return res.status(200).json(result)


})

app.listen(3000, () => {
    console.log('listen 3000')
})