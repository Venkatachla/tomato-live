import type { Pool } from 'pg';
import { Redis } from 'ioredis';
import type { Queue, Job } from 'bullmq';
import { RIDER_GEO_KEY, RIDER_LASTSEEN_KEY } from '../routes/riders.js';

type DispatchData = { orderId: string; attempt: number };
type ExpiryData = { offerId: string };
type GeoResult = [string, string];

export async function processDispatchJob(pool: Pool, redis: Redis, queue: Queue, job: Job, radiusMeters = 5000): Promise<void> {
  if (job.name === 'offer-expiry') {
    const expired = await pool.query<{ order_id: string }>("UPDATE dispatch_offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' AND expires_at<=now() RETURNING order_id", [(job.data as ExpiryData).offerId]);
    if (expired.rowCount) await queue.add('dispatch', { orderId: expired.rows[0]!.order_id, attempt: 0 } satisfies DispatchData, { jobId: `dispatch-${expired.rows[0]!.order_id}-${Date.now()}` });
    return;
  }
  if (job.name !== 'dispatch') return;
  const { orderId, attempt } = job.data as DispatchData;
  const order = await pool.query<{ lat: number; lng: number }>("SELECT r.location_lat AS lat,r.location_lng AS lng FROM orders o JOIN restaurants r ON r.user_id=o.restaurant_id WHERE o.id=$1 AND o.rider_id IS NULL AND o.status<>'CANCELLED'", [orderId]);
  if (!order.rowCount) return;
  const geo = await redis.geosearch(RIDER_GEO_KEY, 'FROMLONLAT', order.rows[0]!.lng, order.rows[0]!.lat, 'BYRADIUS', radiusMeters, 'm', 'WITHDIST', 'ASC', 'COUNT', 10) as GeoResult[];
  const online: string[] = [];
  const pipeline = redis.pipeline(); for (const [id] of geo) pipeline.zscore(RIDER_LASTSEEN_KEY, id);
  const scores = await pipeline.exec();
  geo.forEach(([id], i) => { const score = scores?.[i]?.[1]; if (typeof score === 'string' && Date.now()-Number(score)<=60_000 && Number(score)<=Date.now()) online.push(id); });
  if (online.length) {
    const eligible = await pool.query<{ user_id: string }>("SELECT r.user_id FROM riders r WHERE r.user_id=ANY($1::uuid[]) AND r.active_count<r.capacity AND NOT EXISTS(SELECT 1 FROM dispatch_offers d WHERE d.order_id=$2 AND d.rider_id=r.user_id) ORDER BY array_position($1::uuid[],r.user_id) LIMIT 1", [online, orderId]);
    if (eligible.rowCount) {
      const offer = await pool.query<{ id: string }>("INSERT INTO dispatch_offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'PENDING',now()+interval '30 seconds') RETURNING id", [orderId, eligible.rows[0]!.user_id]);
      await queue.add('offer-expiry', { offerId: offer.rows[0]!.id } satisfies ExpiryData, { delay: 30_000, jobId: `offer-expiry-${offer.rows[0]!.id}` });
      return;
    }
  }
  await queue.add('dispatch', { orderId, attempt: attempt+1 } satisfies DispatchData, { delay: 5_000, jobId: `dispatch-${orderId}-${attempt+1}` });
}
