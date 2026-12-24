import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hashPassword } from '../auth.js';
import { errorResponseSchema } from '../schemas.js';

const bodySchema = z.object({
  riders: z.number().int().min(0).max(100), restaurants: z.number().int().min(0).max(100), customers: z.number().int().min(0).max(100),
  near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }), rider_capacity: z.number().int().positive().max(100),
}).strict();
const outputSchema = { type: 'object', properties: {
  riders: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, token: { type: 'string' }, capacity: { type: 'integer' } } } },
  restaurants: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, token: { type: 'string' } } } },
  customers: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, token: { type: 'string' } } } },
} };
export async function registerEvalRoutes(app: FastifyInstance, pool: Pool, enabled: boolean): Promise<void> {
  if (!enabled) return;
  app.post('/api/eval/actors', { schema: { tags: ['eval'], body: { type: 'object', required: ['riders','restaurants','customers','near','rider_capacity'], properties: { riders: { type: 'integer', minimum: 0 }, restaurants: { type: 'integer', minimum: 0 }, customers: { type: 'integer', minimum: 0 }, near: { type: 'object', required: ['lat','lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' } } }, rider_capacity: { type: 'integer', minimum: 1 } }, additionalProperties: false }, response: { 200: outputSchema, 400: errorResponseSchema, 500: errorResponseSchema } } }, async (request, reply) => {
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'REQUEST_ERROR', message: parsed.error.issues[0]?.message ?? 'Invalid request' } });
    const input = parsed.data;
    const client = await pool.connect();
    const output = { riders: [] as { id: string; token: string; capacity: number }[], restaurants: [] as { id: string; token: string }[], customers: [] as { id: string; token: string }[] };
    try {
      await client.query('BEGIN');
      for (const [role, count] of [['rider', input.riders], ['restaurant', input.restaurants], ['customer', input.customers]] as const) {
        for (let i = 0; i < count; i++) {
          const email = `eval-${randomUUID()}-${randomBytes(8).toString('hex')}@local.invalid`;
          const result = await client.query<{ id: string }>('INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) RETURNING id', [email, await hashPassword(randomBytes(32).toString('hex')), role]);
          const id = result.rows[0]!.id;
          if (role === 'rider') {
            await client.query('INSERT INTO riders(user_id,capacity,location_lat,location_lng) VALUES($1,$2,$3,$4)', [id, input.rider_capacity, input.near.lat + (Math.random() - 0.5) * 0.01, input.near.lng + (Math.random() - 0.5) * 0.01]);
            output.riders.push({ id, token: app.jwt.sign({ sub: id, role }), capacity: input.rider_capacity });
          } else {
            if (role === 'restaurant') await client.query('INSERT INTO restaurants(user_id,location_lat,location_lng) VALUES($1,$2,$3)', [id, input.near.lat + (Math.random() - 0.5) * 0.01, input.near.lng + (Math.random() - 0.5) * 0.01]);
            const entry = { id, token: app.jwt.sign({ sub: id, role }) };
            if (role === 'restaurant') output.restaurants.push(entry); else output.customers.push(entry);
          }
        }
      }
      await client.query('COMMIT');
      return output;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  });
}
