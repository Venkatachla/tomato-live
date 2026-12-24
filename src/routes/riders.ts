import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { authenticate } from '../auth.js';

export const RIDER_GEO_KEY = 'riders:geo';
export const RIDER_LASTSEEN_KEY = 'riders:lastseen';
const ONLINE_WINDOW_MS = 60_000;
export type RiderDistance = { riderId: string; distanceMeters: number };
function haversineMeters(lat1:number,lng1:number,lat2:number,lng2:number):number { const rad=(n:number)=>n*Math.PI/180;const dLat=rad(lat2-lat1),dLng=rad(lng2-lng1),a=Math.sin(dLat/2)**2+Math.cos(rad(lat1))*Math.cos(rad(lat2))*Math.sin(dLng/2)**2;return 6_371_000*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a)); }
function etaSeconds(lat:number,lng:number,destLat:number|null,destLng:number|null):number|null { if(destLat===null||destLng===null)return null;return Math.ceil(haversineMeters(lat,lng,destLat,destLng)/ (20_000/3600)); }

export async function createOffer(pool: Pool, orderId: string, riderId: string): Promise<string> {
  const result = await pool.query<{ id: string }>("INSERT INTO dispatch_offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'PENDING',now()+interval '30 seconds') RETURNING id", [orderId, riderId]);
  return result.rows[0]!.id;
}

export async function acceptOffer(pool: Pool, offerId: string, riderId: string): Promise<{ ok: true } | { error: string; code: string; status: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const offer = await client.query<{ order_id: string }>("UPDATE dispatch_offers SET status='ACCEPTED' WHERE id=$1 AND rider_id=$2 AND status='PENDING' AND expires_at>now() RETURNING order_id", [offerId, riderId]);
    if (!offer.rowCount) { await client.query('ROLLBACK'); return { error: 'Offer expired or unavailable', code: 'OFFER_EXPIRED_OR_UNAVAILABLE', status: 409 }; }
    const order = await client.query('UPDATE orders SET rider_id=$2 WHERE id=$1 AND rider_id IS NULL', [offer.rows[0]!.order_id, riderId]);
    if (!order.rowCount) { await client.query('ROLLBACK'); return { error: 'Order is already assigned', code: 'ORDER_ALREADY_ASSIGNED', status: 409 }; }
    const rider = await client.query('UPDATE riders SET active_count=active_count+1 WHERE user_id=$1 AND active_count<capacity', [riderId]);
    if (!rider.rowCount) { await client.query('ROLLBACK'); return { error: 'Rider is at capacity', code: 'RIDER_AT_CAPACITY', status: 409 }; }
    await client.query('COMMIT');
    return { ok: true };
  } catch (error) {
    await client.query('ROLLBACK');
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
    if (code === '23505') return { error: 'Order is already assigned', code: 'ORDER_ALREADY_ASSIGNED', status: 409 };
    if (code === '40P01' || code === '40001') return { error: 'Order assignment lost a concurrent race; retry the request', code: 'ORDER_ALREADY_ASSIGNED', status: 409 };
    throw error;
  } finally { client.release(); }
}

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

export async function registerRiderRoutes(app: FastifyInstance, pool: Pool, redis: Redis, subscriber?: Redis): Promise<void> {
  app.post('/api/riders/:id/location', { schema: { tags: ['riders'], body: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } }, additionalProperties: false } } }, async (request, reply) => {
    const user = await authenticate(request);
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
    const active=await pool.query<{id:string;status:string;restaurant_lat:number;restaurant_lng:number;delivery_lat:number|null;delivery_lng:number|null}>("SELECT o.id,o.status,rt.location_lat AS restaurant_lat,rt.location_lng AS restaurant_lng,o.delivery_lat,o.delivery_lng FROM orders o JOIN restaurants rt ON rt.user_id=o.restaurant_id WHERE o.rider_id=$1 AND o.status IN ('READY','PICKED_UP') ORDER BY (o.status='PICKED_UP') DESC LIMIT 1",[riderId]);
    if(active.rowCount){const o=active.rows[0]!,destination=o.status==='PICKED_UP'?[o.delivery_lat,o.delivery_lng]:[o.restaurant_lat,o.restaurant_lng];await redis.publish(`order:${o.id}`,JSON.stringify({event:'location',data:{riderId,lat:parsed.data.lat,lng:parsed.data.lng,etaSeconds:etaSeconds(parsed.data.lat,parsed.data.lng,destination[0]!,destination[1]!)}}));}
    return { ok: true };
  });
  // Open SSE streams would otherwise keep app.close() waiting during a redeploy.
  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => { for (const stream of streams) { stream.end(); stream.req.socket.end(); } });
  app.get('/api/orders/:id/track', async (request, reply) => {
    const params=request.params as {id:string};const query=request.query as {token?:string};let user:{sub:string;role:string}|null=null;
    try { const authHeader=request.headers.authorization;const bearer=authHeader?.startsWith('Bearer ')?authHeader.slice(7):undefined;const token=bearer??query.token;if(token){const payload=app.jwt.verify<{sub:string;role:string}>(token);user={sub:payload.sub,role:payload.role};} } catch { user=null; }
    if(!user)return reply.code(401).send({error:{code:'REQUEST_ERROR',message:'Authentication required'}});
    const result=await pool.query<any>('SELECT o.id,o.status,o.customer_id,o.restaurant_id,o.rider_id,o.delivery_lat,o.delivery_lng,rt.location_lat AS restaurant_lat,rt.location_lng AS restaurant_lng FROM orders o JOIN restaurants rt ON rt.user_id=o.restaurant_id WHERE o.id=$1',[params.id]);const order=result.rows[0];if(!order)return reply.code(404).send({error:{code:'REQUEST_ERROR',message:'Order not found'}});
    if(user.role!=='admin'&&user.sub!==order.customer_id&&user.sub!==order.restaurant_id&&user.sub!==order.rider_id)return reply.code(403).send({error:{code:'REQUEST_ERROR',message:'Not authorized to track this order'}});
    const raw=reply.raw;reply.hijack();streams.add(raw);raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});raw.write(`event: status\ndata: ${JSON.stringify({status:order.status,riderId:order.rider_id})}\n\n`);
    if(order.rider_id){const position=await redis.geopos(RIDER_GEO_KEY,order.rider_id);const point=position[0];if(point?.[0]&&point?.[1]){const lng=Number(point[0]),lat=Number(point[1]),dest=order.status==='PICKED_UP'?[order.delivery_lat,order.delivery_lng]:[order.restaurant_lat,order.restaurant_lng];raw.write(`event: location\ndata: ${JSON.stringify({riderId:order.rider_id,lat,lng,etaSeconds:etaSeconds(lat,lng,dest[0],dest[1])})}\n\n`);}}
    const channel=`order:${order.id}`;const handler=(received:string,message:string)=>{if(received!==channel)return;try{const event=JSON.parse(message);raw.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);}catch{}};
    if(subscriber){subscriber.on('message',handler);await subscriber.subscribe(channel);}const heartbeat=setInterval(()=>raw.write(': heartbeat\n\n'),15_000);const cleanup=()=>{streams.delete(raw);clearInterval(heartbeat);if(subscriber){subscriber.removeListener('message',handler);subscriber.unsubscribe(channel).catch(()=>{});}};request.raw.on('close',cleanup);raw.on('close',cleanup);
  });
  app.get('/api/riders/:id/offers', { schema: { tags: ['riders'] } }, async (request, reply) => {
    const user = await authenticate(request); if (!user) return reply.code(401).send({ error: { code: 'REQUEST_ERROR', message: 'Authentication required' } });
    const riderId = (request.params as { id: string }).id; if (user.role !== 'rider' || user.sub !== riderId) return reply.code(403).send({ error: { code: 'REQUEST_ERROR', message: 'Riders can only view their own offers' } });
    const result = await pool.query("SELECT id AS offer_id,order_id FROM dispatch_offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now() ORDER BY created_at", [riderId]); return { offers: result.rows };
  });
  app.post('/api/riders/:id/offers/:offerId/accept', { schema: { tags: ['riders'] } }, async (request, reply) => {
    const user = await authenticate(request); if (!user) return reply.code(401).send({ error: { code: 'REQUEST_ERROR', message: 'Authentication required' } });
    const riderId = (request.params as { id: string }).id; if (user.role !== 'rider' || user.sub !== riderId) return reply.code(403).send({ error: { code: 'REQUEST_ERROR', message: 'Riders can only accept their own offers' } });
    const offerId = (request.params as { offerId: string }).offerId;
    const ownership = await pool.query<{ rider_id: string }>('SELECT rider_id FROM dispatch_offers WHERE id=$1', [offerId]);
    if (!ownership.rowCount) return reply.code(404).send({ error: { code: 'OFFER_NOT_FOUND', message: 'Offer not found' } });
    if (ownership.rows[0]!.rider_id !== riderId) return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'Offer belongs to another rider' } });
    const result = await acceptOffer(pool, offerId, riderId); if ('error' in result) return reply.code(result.status).send({ error: { code: result.code, message: result.error } }); return { accepted: true };
  });
}
