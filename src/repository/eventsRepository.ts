import { db } from '../database/connection'

export async function createEvent(eventName: string, price: number, quantity: number) {
    const result = await db.query(
        `INSERT INTO events (eventName, price, quantity)
         VALUES ($1, $2, $3)
         RETURNING id, eventName, created_at, price, quantity`,
        [eventName, price, quantity]
    );
    return result.rows[0];
}
