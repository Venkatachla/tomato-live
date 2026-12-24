import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { acceptOffer } from '../dispatch/engine.js';

export const RIDER_GEO_KEY = 'riders:geo';
export const RIDER_LASTSEEN_KEY = 'riders:lastseen';
const ONLINE_WINDOW_MS = 60_000;
export type RiderDistance = { riderId: string; distanceMeters: number };

export async function isRiderOnline(redis: Redis, riderId: string, nowMs = Date.now()): Promise<boolean> {
  const score = await redis.zscore(RIDER_LASTSEEN_KEY, riderId);
  return score !== null && nowMs - Number(score) <= ONLINE_WINDOW_MS && Number(score) <= nowMs;
}

export async function nearestOnlineRiders(redis: Redis, lat: number, lng: number, radiusMeters: number, limit: number, nowMs = Date.now()): Promise<RiderDistance[]> {
  const raw = await redis.geosearch(RIDER_GEO_KEY, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusMeters, 'm', 'WITHDIST', 'ASC', 'COUNT', limit) as Array<[string, string]>;
  if (raw.length === 0) return [];
  const pipeline = redis.pipeline();
  for (const [id] of raw) pipeline.zscore(RIDER_LASTSEEN_KEY, id);
  const scores = await pipeline.exec();
  return raw.flatMap(([riderId, distance], index) => {
    const score = scores?.[index]?.[1];
    if (typeof score !== 'string' || nowMs - Number(score) > ONLINE_WINDOW_MS || Number(score) > nowMs) return [];
    return [{ riderId, distanceMeters: Number(distance) }];
  });
}

export async function registerRiderRoutes(app: FastifyInstance, pool: Pool, redis: Redis): Promise<void> {
  const auth = (request: any): { sub: string; role: string } | null => { try { request.jwtVerify(); return request.user; } catch { return null; } };
  app.post('/api/riders/:id/location', { schema: { tags: ['riders'], body: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } }, additionalProperties: false } } }, async (request, reply) => {
    const user = auth(request);
    if (!user) return reply.code(401).send({ error: { code: 'REQUEST_ERROR', message: 'Authentication required' } });
    const riderId = (request.params as { id: string }).id;
    if (user.role !== 'rider' || user.sub !== riderId) return reply.code(403).send({ error: { code: 'REQUEST_ERROR', message: 'Riders can only post their own location' } });
    const parsed = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'REQUEST_ERROR', message: 'Latitude or longitude is out of range' } });
    const nowMs = Date.now();
    const pipeline = redis.pipeline();
    pipeline.geoadd(RIDER_GEO_KEY, parsed.data.lng, parsed.data.lat, riderId);
    pipeline.zadd(RIDER_LASTSEEN_KEY, nowMs, riderId);
    await pipeline.exec();
    return { ok: true };
  });
  app.get('/api/riders/:id/offers', { schema: { tags: ['riders'] } }, async (request, reply) => {
    const user = auth(request); if (!user) return reply.code(401).send({ error: { code: 'REQUEST_ERROR', message: 'Authentication required' } });
    const riderId = (request.params as { id: string }).id; if (user.role !== 'rider' || user.sub !== riderId) return reply.code(403).send({ error: { code: 'REQUEST_ERROR', message: 'Riders can only view their own offers' } });
    const result = await pool.query("SELECT id AS offer_id,order_id FROM dispatch_offers WHERE rider_id=$1 AND state='PENDING' AND expires_at>now() ORDER BY created_at", [riderId]); return { offers: result.rows };
  });
  app.post('/api/riders/:id/offers/:offerId/accept', { schema: { tags: ['riders'] } }, async (request, reply) => {
    const user = auth(request); if (!user) return reply.code(401).send({ error: { code: 'REQUEST_ERROR', message: 'Authentication required' } });
    const riderId = (request.params as { id: string }).id; if (user.role !== 'rider' || user.sub !== riderId) return reply.code(403).send({ error: { code: 'REQUEST_ERROR', message: 'Riders can only accept their own offers' } });
    const result = await acceptOffer(pool, (request.params as { offerId: string }).offerId, riderId); if ('error' in result) return reply.code(result.status ?? 409).send({ error: { code: 'REQUEST_ERROR', message: result.error } }); return { accepted: true };
  });
}
