import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';
import { isRiderOnline, nearestOnlineRiders, RIDER_GEO_KEY, RIDER_LASTSEEN_KEY } from '../src/routes/riders.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required to run rider location integration tests.');
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error('REDIS_URL is required to run rider location integration tests.');
const redis = new Redis(redisUrl);
const appPromise = buildApp({ config: readConfig({ NODE_ENV:'test', HOST:'127.0.0.1', PORT:'3000', DATABASE_URL:databaseUrl, REDIS_URL:redisUrl, JWT_SECRET:'a'.repeat(40), PAYMENT_WEBHOOK_SECRET:'test', EVAL_ENABLED:'false' }), logger:false });
let app: Awaited<typeof appPromise>;
const riderId = 'rider-location-test';
const otherId = 'other-rider-location-test';

beforeAll(async () => { app = await appPromise; });
beforeEach(async () => { await redis.del(RIDER_GEO_KEY, RIDER_LASTSEEN_KEY); });
afterAll(async () => { if (app) await app.close(); await redis.quit(); });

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
