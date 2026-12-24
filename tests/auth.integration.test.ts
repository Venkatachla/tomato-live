import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';

const databaseUrl=process.env.TEST_DATABASE_URL;if(!databaseUrl)throw new Error('TEST_DATABASE_URL is required for auth integration tests.');
const redisValue=process.env.REDIS_URL;if(!redisValue)throw new Error('REDIS_URL is required for auth integration tests.');const redisUrl=new URL(redisValue);redisUrl.pathname='/15';
const pool=new Pool({connectionString:databaseUrl});const redis=new Redis(redisUrl.toString());const secret='a'.repeat(40);
const appPromise=buildApp({config:readConfig({NODE_ENV:'test',HOST:'127.0.0.1',PORT:'3000',DATABASE_URL:databaseUrl,REDIS_URL:redisUrl.toString(),JWT_SECRET:secret,PAYMENT_WEBHOOK_SECRET:'test',EVAL_ENABLED:'true'}),logger:false});let app:Awaited<typeof appPromise>;
let customer:string,restaurant:string,rider:string,admin:string,orderId:string,offerId:string;
function signed(payload:object,key:string){const enc=(x:object|string)=>Buffer.from(typeof x==='string'?x:JSON.stringify(x)).toString('base64url');const input=`${enc({alg:'HS256',typ:'JWT'})}.${enc(payload)}`;return `${input}.${createHmac('sha256',key).update(input).digest('base64url')}`;}
beforeAll(async()=>{for(const file of ['001_users.sql','002_orders.sql','003_payment_events.sql','004_dispatch.sql','005_order_destination.sql','006_order_delay_reason.sql'])await pool.query(await readFile(new URL(`../src/db/migrations/${file}`,import.meta.url),'utf8'));app=await appPromise;});
beforeEach(async()=>{await redis.flushdb();await pool.query('TRUNCATE payment_events,order_status_history,dispatch_offers,payments,orders,riders,restaurants,users RESTART IDENTITY CASCADE');const make=async(role:string)=>{const r=await pool.query<{id:string}>('INSERT INTO users(email,password_hash,role) VALUES($1,\'x\',$2) RETURNING id',[`${crypto.randomUUID()}@test.invalid`,role]);return r.rows[0]!.id;};customer=await make('customer');restaurant=await make('restaurant');rider=await make('rider');admin=await make('admin');await pool.query('INSERT INTO restaurants(user_id,location_lat,location_lng) VALUES($1,0,0)',[restaurant]);await pool.query('INSERT INTO riders(user_id,capacity,location_lat,location_lng) VALUES($1,2,0,0)',[rider]);const o=await pool.query("INSERT INTO orders(customer_id,restaurant_id,status,total,request_hash,idempotency_key) VALUES($1,$2,'READY',10,'x',$3) RETURNING id",[customer,restaurant,crypto.randomUUID()]);orderId=o.rows[0]!.id;const offer=await pool.query("INSERT INTO dispatch_offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'PENDING',now()+interval '30 seconds') RETURNING id",[orderId,rider]);offerId=offer.rows[0]!.id;});
afterAll(async()=>{if(app)await app.close();await redis.quit();await pool.end();});

describe('JWT failures on protected routes',()=>{
 it('returns 401 for missing, malformed, expired, and wrong-secret tokens and keeps serving',async()=>{
  const valid=app.jwt.sign({sub:customer,role:'customer'});const expired=signed({sub:customer,role:'customer',exp:Math.floor(Date.now()/1000)-30},secret);const wrong=signed({sub:customer,role:'customer',exp:Math.floor(Date.now()/1000)+60},'z'.repeat(40));
  const routes:Array<{method:'GET'|'POST';url:string;body?:object;headers?:Record<string,string>;queryToken?:boolean}>=[
   {method:'POST',url:'/api/orders',body:{restaurant_id:restaurant,total:10},headers:{'idempotency-key':crypto.randomUUID()}},
   {method:'GET',url:`/api/orders/${orderId}`},
   {method:'POST',url:`/api/orders/${orderId}/status`,body:{status:'CANCELLED'}},
   {method:'POST',url:`/api/riders/${rider}/location`,body:{lat:0,lng:0}},
   {method:'GET',url:`/api/riders/${rider}/offers`},
   {method:'POST',url:`/api/riders/${rider}/offers/${offerId}/accept`},
   {method:'GET',url:`/api/orders/${orderId}/track`},
   {method:'POST',url:'/api/support/ask',body:{question:'Help with my order'}},
   {method:'GET',url:'/api/admin/delay-reasons'},
  ];
  for(const route of routes){for(const token of [null,'malformed-token',expired,wrong]){const url=route.queryToken&&token?`${route.url}?token=${encodeURIComponent(token)}`:route.url;const response=await app.inject({method:route.method,url,headers:{...route.headers,...(token&&!route.queryToken?{authorization:`Bearer ${token}`}:{})},payload:route.body});expect(response.statusCode,`${route.method} ${route.url} token=${token??'missing'}`).toBe(401);expect(response.json().error.code).toBe('REQUEST_ERROR');expect((await app.inject({method:'GET',url:'/docs'})).statusCode).toBe(200);}}
  const queryMissing=await app.inject({method:'GET',url:`/api/orders/${orderId}/track?token=malformed-token`});expect(queryMissing.statusCode).toBe(401);expect(app.jwt.verify<{sub:string}>(valid).sub).toBe(customer);
 });
});
