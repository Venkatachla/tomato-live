import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';
import { isRiderOnline, nearestOnlineRiders, RIDER_GEO_KEY, RIDER_LASTSEEN_KEY } from '../src/routes/riders.js';
import { createOffer } from '../src/routes/riders.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required to run rider location integration tests.');
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error('REDIS_URL is required to run rider location integration tests.');
const redis = new Redis(redisUrl);
const pool = new Pool({ connectionString: databaseUrl });
const appPromise = buildApp({ config: readConfig({ NODE_ENV:'test', HOST:'127.0.0.1', PORT:'3000', DATABASE_URL:databaseUrl, REDIS_URL:redisUrl, JWT_SECRET:'a'.repeat(40), PAYMENT_WEBHOOK_SECRET:'test', EVAL_ENABLED:'false' }), logger:false });
let app: Awaited<typeof appPromise>;
const riderId = 'rider-location-test';
const otherId = 'other-rider-location-test';

let restaurantId:string, customerId:string, riderIds:string[];
beforeAll(async () => { for(const file of ['001_users.sql','002_orders.sql','003_payment_events.sql','004_dispatch.sql']) await pool.query(await readFile(new URL(`../src/db/migrations/${file}`,import.meta.url),'utf8')); app = await appPromise; });
beforeEach(async () => { await redis.del(RIDER_GEO_KEY, RIDER_LASTSEEN_KEY); await pool.query('TRUNCATE payment_events,order_status_history,dispatch_offers,payments,orders,riders,restaurants,users RESTART IDENTITY CASCADE'); const make=async(role:string)=>{const r=await pool.query<{id:string}>('INSERT INTO users(email,password_hash,role) VALUES($1,\'x\',$2) RETURNING id',[`${crypto.randomUUID()}@test.invalid`,role]);return r.rows[0]!.id;};customerId=await make('customer');restaurantId=await make('restaurant');await pool.query('INSERT INTO restaurants(user_id,location_lat,location_lng) VALUES($1,0,0)',[restaurantId]);riderIds=[]; });
afterAll(async () => { if (app) await app.close(); await redis.quit(); await pool.end(); });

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
