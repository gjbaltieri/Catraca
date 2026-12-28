import { db } from '../database/connection';

export async function createOrder(
    eventId: number,
    customerEmail: string,
    quantity: number,
    idempotencyKey: string
) {
    if (idempotencyKey) {
        const existing = await db.query(
            `SELECT * FROM orders WHERE idempotency_key = $1`,
            [idempotencyKey]
        );
        if (existing.rows[0]) {
            return { order: existing.rows[0], alreadyExisted: true };
        }
    }

    const client = await db.connect();

    try {
        await client.query('BEGIN');

        const eventRes = await client.query(
            `SELECT quantity FROM events WHERE id = $1 FOR UPDATE`,
            [eventId]
        );
        const event = eventRes.rows[0];

        if (!event) {
            await client.query('ROLLBACK');
            return { error: 'NOT_FOUND' as const };
        }
        const existingInTx = await client.query(
            `SELECT * FROM orders WHERE idempotency_key = $1`,
            [idempotencyKey]
        );
        if (existingInTx.rows[0]) {
            await client.query('ROLLBACK');
            return { order: existingInTx.rows[0], alreadyExisted: true };
        }

        if (event.quantity < quantity) {
            await client.query('ROLLBACK');
            return { error: 'SOLD_OUT' as const };
        }

        await client.query(
            `UPDATE events SET quantity = quantity - $1 WHERE id = $2`,
            [quantity, eventId]
        );

        const orderRes = await client.query(
            `INSERT INTO orders (event_id, customer_email, quantity, status, idempotency_key)
             VALUES ($1, $2, $3, 'CONFIRMED', $4)
             RETURNING *`,
            [eventId, customerEmail, quantity, idempotencyKey]
        );

        await client.query('COMMIT');
        return { order: orderRes.rows[0], alreadyExisted: false };
    } catch (err: any) {
        await client.query('ROLLBACK');

        if (err.code === '23505' && idempotencyKey) {
            const existing = await db.query(
                `SELECT * FROM orders WHERE idempotency_key = $1`,
                [idempotencyKey]
            );
            if (existing.rows[0]) {
                return { order: existing.rows[0], alreadyExisted: true };
            }
        }

        throw err;
    } finally {
        client.release();
    }
}

export async function getOrderById(id: number) {
    const result = await db.query(
        `SELECT * FROM orders WHERE id = $1;`,
        [id]
    );
    return result.rows[0] ?? null;
}

export async function createPendingOrder(
    eventId: number,
    customerEmail: string,
    quantity: number,
    idempotencyKey: string
) {
    try {

        const { rows } = await db.query(
            `INSERT INTO orders (event_id, customer_email, quantity, status, idempotency_key)
             VALUES ($1, $2, $3, 'PENDING', $4)
             RETURNING *`,
            [eventId, customerEmail, quantity, idempotencyKey]
        );
        return { order: rows[0], alreadyExisted: false }
    } catch (err: any) {
        if (err.code === '23505') {
            const existing = await db.query(
                `SELECT * FROM orders WHERE idempotency_key = $1`,
                [idempotencyKey]
            );
            return { order: existing.rows[0], alreadyExisted: true }
        }

        if (err.code === '23503') {
            return { error: 'NOT_FOUND' as const } //erro se a idempotency_key não existir
        }

        throw err;
    }
}

export async function processOrder(orderId: number): Promise<'CONFIRMED' | 'SOLD_OUT' | 'IGNORED' | 'PENDING'> {
    const client = await db.connect();

    try {
        await client.query('BEGIN');

        // Trava o pedido e garante idempotência do próprio Worker em caso de retry
        const orderRes = await client.query(
            `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
            [orderId]
        );
        const order = orderRes.rows[0];

        if (!order || order.status !== 'PENDING') {
            await client.query('ROLLBACK');
            return order?.status ?? 'IGNORED';
        }

        // Trava o evento e confere estoque
        const eventRes = await client.query(
            `SELECT quantity FROM events WHERE id = $1 FOR UPDATE`,
            [order.event_id]
        );
        const event = eventRes.rows[0];

        if (!event || event.quantity < order.quantity) {
            await client.query(
                `UPDATE orders SET status = 'SOLD_OUT' WHERE id = $1`,
                [orderId]
            );
            await client.query('COMMIT');
            return 'SOLD_OUT';
        }

        // Debita estoque e confirma o pedido
        await client.query(
            `UPDATE events SET quantity = quantity - $1 WHERE id = $2`,
            [order.quantity, order.event_id]
        );

        await client.query(
            `UPDATE orders SET status = 'CONFIRMED' WHERE id = $1`,
            [orderId]
        );

        await client.query('COMMIT');
        return 'CONFIRMED';
    } catch (err) {
        await client.query('ROLLBACK');
        throw err; //Relança erro de infra para o BullMQ fazer retry
    } finally {
        client.release();
    }
}