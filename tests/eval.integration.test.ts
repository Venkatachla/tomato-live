import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { readFile } from 'node:fs/promises';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';

const databaseUrl=process.env.TEST_DATABASE_URL;if(!databaseUrl)throw new Error('TEST_DATABASE_URL is required for eval integration tests.');
const redisValue=process.env.REDIS_URL;if(!redisValue)throw new Error('REDIS_URL is required for eval integration tests.');
const redisUrl=new URL(redisValue);redisUrl.pathname='/15';
const pool=new Pool({connectionString:databaseUrl});const redis=new Redis(redisUrl.toString());
const appPromise=buildApp({config:readConfig({NODE_ENV:'test',HOST:'127.0.0.1',PORT:'3000',DATABASE_URL:databaseUrl,REDIS_URL:redisUrl.toString(),JWT_SECRET:'a'.repeat(40),PAYMENT_WEBHOOK_SECRET:'test',EVAL_ENABLED:'true'}),logger:false});let app:Awaited<typeof appPromise>;
beforeAll(async()=>{for(const file of ['001_users.sql','002_orders.sql','003_payment_events.sql','004_dispatch.sql','005_order_destination.sql','006_order_delay_reason.sql'])await pool.query(await readFile(new URL(`../src/db/migrations/${file}`,import.meta.url),'utf8'));app=await appPromise;});
beforeEach(async()=>{await redis.flushdb();await pool.query('TRUNCATE payment_events,order_status_history,dispatch_offers,payments,orders,riders,restaurants,users RESTART IDENTITY CASCADE');});
afterAll(async()=>{if(app)await app.close();await redis.quit();await pool.end();});

describe('eval actor creation on real PostgreSQL',()=>{
 it('returns role tokens, persists requested capacities, and places actors near the target on repeat calls',async()=>{
  const requestBody={riders:3,restaurants:2,customers:2,near:{lat:12.97,lng:77.59},rider_capacity:2};
  const call=()=>app.inject({method:'POST',url:'/api/eval/actors',payload:requestBody});
  const first=await call(),second=await call();expect(first.statusCode).toBe(200);expect(second.statusCode).toBe(200);
  for(const response of [first,second]){const body=response.json();expect(Object.keys(body).sort()).toEqual(['customers','restaurants','riders']);expect(body.riders).toHaveLength(3);expect(body.restaurants).toHaveLength(2);expect(body.customers).toHaveLength(2);
   for(const role of ['riders','restaurants','customers'] as const)for(const actor of body[role]){const claims=app.jwt.verify<{sub:string;role:string}>(actor.token);const expectedRole=role==='riders'?'rider':role==='restaurants'?'restaurant':'customer';expect(claims).toMatchObject({sub:actor.id,role:expectedRole});const dbRole=await pool.query('SELECT role FROM users WHERE id=$1',[actor.id]);expect(dbRole.rows[0]!.role).toBe(expectedRole);}
   for(const rider of body.riders){expect(rider.capacity).toBe(2);const row=await pool.query<{capacity:number;location_lat:number;location_lng:number}>('SELECT capacity,location_lat,location_lng FROM riders WHERE user_id=$1',[rider.id]);expect(row.rows[0]!.capacity).toBe(2);expect(Math.abs(row.rows[0]!.location_lat-12.97)).toBeLessThanOrEqual(0.005);expect(Math.abs(row.rows[0]!.location_lng-77.59)).toBeLessThanOrEqual(0.005);const posted=await app.inject({method:'POST',url:`/api/riders/${rider.id}/location`,headers:{authorization:`Bearer ${rider.token}`},payload:{lat:12.97,lng:77.59}});expect(posted.statusCode).toBe(200);}
  }
  expect((await pool.query('SELECT count(*)::int AS n FROM users WHERE email LIKE \'eval-%@local.invalid\'')).rows[0]!.n).toBe(14);
 });
});
