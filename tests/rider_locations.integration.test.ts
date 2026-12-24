import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { Queue, type Job } from 'bullmq';
import { readFile } from 'node:fs/promises';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';
import { isRiderOnline, nearestOnlineRiders, RIDER_GEO_KEY, RIDER_LASTSEEN_KEY } from '../src/routes/riders.js';
import { createOffer } from '../src/routes/riders.js';
import { processDispatchJob } from '../src/dispatch/engine.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required to run rider location integration tests.');
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error('REDIS_URL is required to run rider location integration tests.');
const testRedisUrl = new URL(redisUrl); testRedisUrl.pathname = '/15';
const redis = new Redis(testRedisUrl.toString());
const pool = new Pool({ connectionString: databaseUrl });
const dispatchQueue = new Queue('dispatch-test', { connection: redis });
const liveQueue = new Queue('dispatch', { connection: redis });
const appPromise = buildApp({ config: readConfig({ NODE_ENV:'test', HOST:'127.0.0.1', PORT:'3000', DATABASE_URL:databaseUrl, REDIS_URL:testRedisUrl.toString(), JWT_SECRET:'a'.repeat(40), PAYMENT_WEBHOOK_SECRET:'test', EVAL_ENABLED:'false' }), logger:false });
let app: Awaited<typeof appPromise>;
const riderId = 'a1111111-1111-4111-8111-111111111111';
const otherId = 'b2222222-2222-4222-8222-222222222222';

let restaurantId:string, customerId:string, riderIds:string[];
beforeAll(async () => { for(const file of ['001_users.sql','002_orders.sql','003_payment_events.sql','004_dispatch.sql','005_order_destination.sql']) await pool.query(await readFile(new URL(`../src/db/migrations/${file}`,import.meta.url),'utf8')); app = await appPromise; });
beforeEach(async () => { for(let i=0;i<100;i++){const counts=await liveQueue.getJobCounts('active','waiting');if(!counts.active&&!counts.waiting)break;await new Promise(r=>setTimeout(r,20));} await liveQueue.obliterate({force:true}); await dispatchQueue.obliterate({force:true}); await redis.flushdb(); await pool.query('TRUNCATE payment_events,order_status_history,dispatch_offers,payments,orders,riders,restaurants,users RESTART IDENTITY CASCADE'); const make=async(role:string)=>{const r=await pool.query<{id:string}>('INSERT INTO users(email,password_hash,role) VALUES($1,\'x\',$2) RETURNING id',[`${crypto.randomUUID()}@test.invalid`,role]);return r.rows[0]!.id;};customerId=await make('customer');restaurantId=await make('restaurant');await pool.query('INSERT INTO restaurants(user_id,location_lat,location_lng) VALUES($1,0,0)',[restaurantId]);riderIds=[]; });
afterAll(async () => { if (app) await app.close(); await liveQueue.close(); await dispatchQueue.close(); await redis.quit(); await pool.end(); });

describe('rider locations with real Redis', () => {
  it('stores posted location in GEO and last-seen', async () => {
    const response = await app.inject({ method:'POST', url:`/api/riders/${riderId}/location`, headers:{authorization:`Bearer ${app.jwt.sign({sub:riderId,role:'rider'})}`}, payload:{lat:12.9716,lng:77.5946} });
    expect(response.statusCode).toBe(200);
    expect(await redis.geopos(RIDER_GEO_KEY,riderId)).not.toBeNull();
    expect(await isRiderOnline(redis,riderId)).toBe(true);
  });
  it('rejects a rider posting for a different rider', async () => {
    const response = await app.inject({ method:'POST', url:`/api/riders/${otherId}/location`, headers:{authorization:`Bearer ${app.jwt.sign({sub:riderId,role:'rider'})}`}, payload:{lat:12,lng:77} });
    expect(response.statusCode).toBe(403);
    expect(await redis.geopos(RIDER_GEO_KEY,otherId)).toEqual([null]);
  });
  it('excludes a rider silent for more than 60 seconds', async () => {
    await redis.geoadd(RIDER_GEO_KEY,77.5946,12.9716,riderId);
    await redis.zadd(RIDER_LASTSEEN_KEY,Date.now()-60_001,riderId);
    expect(await isRiderOnline(redis,riderId)).toBe(false);
    expect(await nearestOnlineRiders(redis,12.9716,77.5946,1000,10)).toEqual([]);
  });
  it('returns nearest online riders in distance order', async () => {
    const now=Date.now();
    await redis.geoadd(RIDER_GEO_KEY,77.5946,12.9716,riderId,77.5956,12.9716,otherId);
    await redis.zadd(RIDER_LASTSEEN_KEY,now,riderId,now,otherId);
    const result=await nearestOnlineRiders(redis,12.9716,77.5946,1000,10);
    expect(result.map(x=>x.riderId)).toEqual([riderId,otherId]);
    expect(result[0]!.distanceMeters).toBeLessThan(result[1]!.distanceMeters);
  });
});

describe('rider offers with real PostgreSQL',()=>{
 async function newRider(capacity:number){const id=crypto.randomUUID();await pool.query("INSERT INTO users(id,email,password_hash,role) VALUES($1,$2,'x','rider')",[id,`${id}@test.invalid`]);await pool.query('INSERT INTO riders(user_id,capacity,location_lat,location_lng) VALUES($1,$2,0,0)',[id,capacity]);riderIds.push(id);return id;}
 async function newOrder(){const r=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key) VALUES($1,$2,'READY',10,'x',$3) RETURNING id",[customerId,restaurantId,crypto.randomUUID()]);return r.rows[0]!.id;}
 async function accept(rider:string,offer:string){return app.inject({method:'POST',url:`/api/riders/${rider}/offers/${offer}/accept`,headers:{authorization:`Bearer ${app.jwt.sign({sub:rider,role:'rider'})}`}});}
 it('allows exactly one of 50 riders to accept one order',async()=>{const orderId=await newOrder();const riders=await Promise.all(Array.from({length:50},()=>newRider(1)));const offers=await Promise.all(riders.map(id=>createOffer(pool,orderId,id)));const responses=await Promise.all(riders.map((id,i)=>accept(id,offers[i]!)));const counts=responses.reduce<Record<string,number>>((a,r)=>{const body=r.json();const key=`${r.statusCode} ${body?.error?.code??'success'} ${body?.error?.message??''}`;a[key]=(a[key]??0)+1;return a;},{});console.log('50-accept actual response counts:',counts);expect(responses.filter(r=>r.statusCode===200)).toHaveLength(1);expect(responses.filter(r=>r.statusCode===409)).toHaveLength(49);});
 it('enforces capacity atomically across five orders',async()=>{const rider=await newRider(2);const pairs=await Promise.all(Array.from({length:5},async()=>{const orderId=await newOrder();return createOffer(pool,orderId,rider);}));const responses=await Promise.all(pairs.map(id=>accept(rider,id)));expect(responses.filter(r=>r.statusCode===200)).toHaveLength(2);expect((await pool.query('SELECT active_count FROM riders WHERE user_id=$1',[rider])).rows[0]!.active_count).toBe(2);});
 it('rejects late and other-rider accepts',async()=>{const orderId=await newOrder(),rider=await newRider(1),other=await newRider(1),offer=await createOffer(pool,orderId,rider);await pool.query("UPDATE dispatch_offers SET expires_at=now()-interval '1 second' WHERE id=$1",[offer]);expect((await accept(rider,offer)).statusCode).toBe(409);const freshOrder=await newOrder(),fresh=await createOffer(pool,freshOrder,rider);expect((await accept(other,fresh)).statusCode).toBe(403);});
});

describe('BullMQ dispatch flow with real PostgreSQL and Redis',()=>{
 async function rider(capacity=2){const id=crypto.randomUUID();await pool.query("INSERT INTO users(id,email,password_hash,role) VALUES($1,$2,'x','rider')",[id,`${id}@test.invalid`]);await pool.query('INSERT INTO riders(user_id,capacity,location_lat,location_lng) VALUES($1,$2,0,0)',[id,capacity]);riderIds.push(id);return id;}
 async function order(status='READY',riderId:string|null=null){const r=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key,rider_id) VALUES($1,$2,$3,10,'x',$4,$5) RETURNING id",[customerId,restaurantId,status,crypto.randomUUID(),riderId]);return r.rows[0]!.id;}
 async function location(id:string,lng:number){await redis.geoadd(RIDER_GEO_KEY,lng,0,id);await redis.zadd(RIDER_LASTSEEN_KEY,Date.now(),id);}
 async function run(name:string,data:object){await processDispatchJob(pool,redis,dispatchQueue,{name,data} as Job);}
 async function pending(orderId:string){return (await pool.query<{rider_id:string}>('SELECT rider_id FROM dispatch_offers WHERE order_id=$1 AND status=\'PENDING\' ORDER BY created_at',[orderId])).rows.map(r=>r.rider_id);}
 it('READY transition dispatches to the nearest online rider',async()=>{const near=await rider(),far=await rider();await location(near,0.001);await location(far,0.02);const o=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key) VALUES($1,$2,'ACCEPTED',10,'x',$3) RETURNING id",[customerId,restaurantId,crypto.randomUUID()]);await pool.query("INSERT INTO payments(order_id,status) VALUES($1,'SUCCEEDED')",[o.rows[0]!.id]);const result=await app.inject({method:'POST',url:`/api/orders/${o.rows[0]!.id}/status`,headers:{authorization:`Bearer ${app.jwt.sign({sub:restaurantId,role:'restaurant'})}`},payload:{status:'READY'}});expect(result.statusCode).toBe(200);for(let i=0;i<30&&!(await pending(o.rows[0]!.id)).length;i++)await new Promise(r=>setTimeout(r,50));expect(await pending(o.rows[0]!.id)).toEqual([near]);});
 it('expires an offer and dispatches to the next rider',async()=>{const first=await rider(),second=await rider();await location(first,0.001);await location(second,0.002);const id=await order();await run('dispatch',{orderId:id,attempt:0});const original=(await pool.query<{id:string}>('SELECT id FROM dispatch_offers WHERE order_id=$1',[id])).rows[0]!.id;await pool.query("UPDATE dispatch_offers SET expires_at=now()-interval '1 second' WHERE id=$1",[original]);await run('offer-expiry',{offerId:original});const queued=await dispatchQueue.getJobs(['waiting']);expect(queued.length).toBe(1);await run(queued[0]!.name,queued[0]!.data);expect((await pool.query('SELECT status FROM dispatch_offers WHERE id=$1',[original])).rows[0]!.status).toBe('EXPIRED');expect(await pending(id)).toEqual([second]);});
 it('retries when nobody is eligible and dispatches after a rider comes online',async()=>{const id=await rider();const o=await order();await run('dispatch',{orderId:o,attempt:0});const retry=await dispatchQueue.getJobs(['delayed']);expect(retry.length).toBe(1);await location(id,0.001);await run('dispatch',retry[0]!.data);expect(await pending(o)).toEqual([id]);});
 it('skips offline and at-capacity riders',async()=>{const offline=await rider(),full=await rider(1),eligible=await rider();await location(offline,0.001);await redis.zadd(RIDER_LASTSEEN_KEY,Date.now()-61_000,offline);await location(full,0.002);await pool.query('UPDATE riders SET active_count=capacity WHERE user_id=$1',[full]);await location(eligible,0.003);const o=await order();await run('dispatch',{orderId:o,attempt:0});expect(await pending(o)).toEqual([eligible]);});
 it('releases capacity once on delivery and cancellation',async()=>{const id=await rider(3);for(const terminal of ['DELIVERED','CANCELLED']){const state=terminal==='DELIVERED'?'PICKED_UP':'READY';const o=await order(state,id);await pool.query('UPDATE riders SET active_count=active_count+1 WHERE user_id=$1',[id]);const actor=terminal==='DELIVERED'?id:customerId,role=terminal==='DELIVERED'?'rider':'customer';const response=await app.inject({method:'POST',url:`/api/orders/${o}/status`,headers:{authorization:`Bearer ${app.jwt.sign({sub:actor,role})}`},payload:{status:terminal}});expect(response.statusCode).toBe(200);}expect((await pool.query('SELECT active_count FROM riders WHERE user_id=$1',[id])).rows[0]!.active_count).toBe(0);});
 it('does not offer twice or dispatch cancelled/assigned orders',async()=>{const id=await rider();await location(id,0.001);const o=await order();await run('dispatch',{orderId:o,attempt:0});await run('dispatch',{orderId:o,attempt:1});expect(await pending(o)).toHaveLength(1);const cancelled=await order('CANCELLED');const assigned=await order('READY',id);await run('dispatch',{orderId:cancelled,attempt:0});await run('dispatch',{orderId:assigned,attempt:0});expect(await pending(cancelled)).toHaveLength(0);expect(await pending(assigned)).toHaveLength(0);});
});

describe('order tracking SSE with real PostgreSQL and Redis',()=>{
 async function listenPort(){if(!app.server.listening)await app.listen({host:'127.0.0.1',port:0});return (app.server.address() as {port:number}).port;}
 async function eventReader(response:Response){const reader=response.body!.getReader(),decoder=new TextDecoder();let buffered='';return {async next(){while(true){const split=buffered.indexOf('\n\n');if(split>=0){const event=buffered.slice(0,split);buffered=buffered.slice(split+2);return event;}const chunk=await reader.read();if(chunk.done)throw new Error('SSE stream closed before next event');buffered+=decoder.decode(chunk.value,{stream:true});}},close(){return reader.cancel();}};}
 async function rider(){const id=crypto.randomUUID();await pool.query("INSERT INTO users(id,email,password_hash,role) VALUES($1,$2,'x','rider')",[id,`${id}@test.invalid`]);await pool.query('INSERT INTO riders(user_id,capacity,location_lat,location_lng) VALUES($1,2,0,0)',[id]);return id;}
 it('requires a valid header or query token',async()=>{const orderId=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key) VALUES($1,$2,'PLACED',10,'x',$3) RETURNING id",[customerId,restaurantId,crypto.randomUUID()]);const url=`/api/orders/${orderId.rows[0]!.id}/track`;expect((await app.inject({method:'GET',url})).statusCode).toBe(401);expect((await app.inject({method:'GET',url:`${url}?token=not-a-jwt`})).statusCode).toBe(401);});
 it('rejects a non-owner, then sends initial status and status changes',async()=>{const id=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key) VALUES($1,$2,'PLACED',10,'x',$3) RETURNING id",[customerId,restaurantId,crypto.randomUUID()]);const orderId=id.rows[0]!.id;const denied=await app.inject({method:'GET',url:`/api/orders/${orderId}/track?token=${app.jwt.sign({sub:crypto.randomUUID(),role:'customer'})}`});expect(denied.statusCode).toBe(403);const response=await fetch(`http://127.0.0.1:${await listenPort()}/api/orders/${orderId}/track?token=${app.jwt.sign({sub:customerId,role:'customer'})}`);expect(response.headers.get('content-type')).toContain('text/event-stream');const stream=await eventReader(response);expect(await stream.next()).toContain('"status":"PLACED"');await pool.query("UPDATE orders SET status='ACCEPTED' WHERE id=$1",[orderId]);await redis.publish(`order:${orderId}`,JSON.stringify({event:'status',data:{status:'ACCEPTED',riderId:null}}));expect(await stream.next()).toContain('"status":"ACCEPTED"');await stream.close();});
 it('publishes rider location with ETA that decreases as the rider approaches',async()=>{const riderId=await rider();const orderId=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key,rider_id,delivery_lat,delivery_lng) VALUES($1,$2,'PICKED_UP',10,'x',$3,$4,0,0.1) RETURNING id",[customerId,restaurantId,crypto.randomUUID(),riderId]);const id=orderId.rows[0]!.id;await redis.geoadd(RIDER_GEO_KEY,0.09,0,riderId);await redis.zadd(RIDER_LASTSEEN_KEY,Date.now(),riderId);const response=await fetch(`http://127.0.0.1:${await listenPort()}/api/orders/${id}/track`,{headers:{authorization:`Bearer ${app.jwt.sign({sub:riderId,role:'rider'})}`}});const stream=await eventReader(response);try{expect(await stream.next()).toContain('event: status');const initial=JSON.parse((await stream.next()).split('data: ')[1]!);expect(initial.etaSeconds).toBeGreaterThan(0);const post=async(lng:number)=>app.inject({method:'POST',url:`/api/riders/${riderId}/location`,headers:{authorization:`Bearer ${app.jwt.sign({sub:riderId,role:'rider'})}`},payload:{lat:0,lng}});expect((await post(0.095)).statusCode).toBe(200);const farther=JSON.parse((await stream.next()).split('data: ')[1]!);expect((await post(0.098)).statusCode).toBe(200);const nearer=JSON.parse((await stream.next()).split('data: ')[1]!);expect(nearer.etaSeconds).toBeLessThan(farther.etaSeconds);}finally{await stream.close();}});
 it('targets the restaurant before pickup and sends null ETA without a delivery destination',async()=>{const riderId=await rider();await redis.geoadd(RIDER_GEO_KEY,0.01,0,riderId);await redis.zadd(RIDER_LASTSEEN_KEY,Date.now(),riderId);const ready=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key,rider_id,delivery_lat,delivery_lng) VALUES($1,$2,'READY',10,'x',$3,$4,0,0.1) RETURNING id",[customerId,restaurantId,crypto.randomUUID(),riderId]);const readyResponse=await fetch(`http://127.0.0.1:${await listenPort()}/api/orders/${ready.rows[0]!.id}/track?token=${app.jwt.sign({sub:customerId,role:'customer'})}`);const readyStream=await eventReader(readyResponse);try{await readyStream.next();const restaurantEta=JSON.parse((await readyStream.next()).split('data: ')[1]!);expect(restaurantEta.etaSeconds).toBeGreaterThan(0);expect(restaurantEta.etaSeconds).toBeLessThan(1000);}finally{await readyStream.close();}const picked=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key,rider_id) VALUES($1,$2,'PICKED_UP',10,'x',$3,$4) RETURNING id",[customerId,restaurantId,crypto.randomUUID(),riderId]);const pickedResponse=await fetch(`http://127.0.0.1:${await listenPort()}/api/orders/${picked.rows[0]!.id}/track?token=${app.jwt.sign({sub:customerId,role:'customer'})}`);const pickedStream=await eventReader(pickedResponse);try{await pickedStream.next();const missingDestination=JSON.parse((await pickedStream.next()).split('data: ')[1]!);expect(missingDestination.etaSeconds).toBeNull();}finally{await pickedStream.close();}});
});
