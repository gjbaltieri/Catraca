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

export async function getEvents(minQuantity = 0) {
    const result = await db.query(
        `SELECT * FROM events WHERE quantity > $1 ORDER BY created_at ASC;`,
        [minQuantity]
    );
    return result.rows;
}

export async function getEventById(id: number) {
    const result = await db.query(
        `SELECT * FROM events WHERE id = $1;`,
        [id]
    );
    return result.rows[0] ?? null;
}