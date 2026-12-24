import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { errorResponseSchema } from '../schemas.js';

const bodySchema=z.object({id:z.string().min(1).max(200),type:z.literal('payment.succeeded'),data:z.object({order_id:z.string().uuid(),amount:z.number().positive()}).strict()}).strict();
export async function registerPaymentRoutes(app:FastifyInstance,pool:Pool,secret:string):Promise<void>{
 app.post('/api/payments/webhook',{schema:{tags:['payments'],headers:{type:'object',required:['x-signature'],properties:{'x-signature':{type:'string'}}},body:{type:'object',required:['id','type','data'],properties:{id:{type:'string'},type:{type:'string',enum:['payment.succeeded']},data:{type:'object',required:['order_id','amount'],properties:{order_id:{type:'string',format:'uuid'},amount:{type:'number'}}}},additionalProperties:false},response:{200:{type:'object',required:['received','duplicate'],properties:{received:{type:'boolean'},duplicate:{type:'boolean'}}},400:errorResponseSchema,401:errorResponseSchema,404:errorResponseSchema,409:errorResponseSchema}},},async(req,reply)=>{
  const raw=(req as typeof req & {rawBody?:Buffer}).rawBody;if(!raw)return reply.code(400).send({error:{code:'REQUEST_ERROR',message:'Raw request body unavailable'}});
  const header=req.headers['x-signature'];const match=typeof header==='string'?/^t=(\d+),v1=([a-f0-9]{64})$/i.exec(header):null;if(!match)return reply.code(401).send({error:{code:'REQUEST_ERROR',message:'Invalid webhook signature'}});
  const timestamp=Number(match[1]);if(!Number.isSafeInteger(timestamp)||Math.abs(Date.now()/1000-timestamp)>300)return reply.code(401).send({error:{code:'REQUEST_ERROR',message:'Webhook timestamp is outside the 5 minute window'}});
  const expected=createHmac('sha256',secret).update(`${match[1]}.`).update(raw).digest();const supplied=Buffer.from(match[2]!, 'hex');if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))return reply.code(401).send({error:{code:'REQUEST_ERROR',message:'Invalid webhook signature'}});
  const parsed=bodySchema.safeParse(req.body);if(!parsed.success)return reply.code(400).send({error:{code:'REQUEST_ERROR',message:parsed.error.issues[0]?.message??'Invalid webhook body'}});const event=parsed.data;
  const client=await pool.connect();try{await client.query('BEGIN');const inserted=await client.query('INSERT INTO payment_events(event_id,order_id,event_type) VALUES($1,$2,$3) ON CONFLICT(event_id) DO NOTHING RETURNING event_id',[event.id,event.data.order_id,event.type]);if(!inserted.rowCount){await client.query('COMMIT');return {received:true,duplicate:true};}
   const o=await client.query<any>('SELECT id,total,currency FROM orders WHERE id=$1 FOR UPDATE',[event.data.order_id]);if(!o.rowCount){await client.query('ROLLBACK');return reply.code(404).send({error:{code:'REQUEST_ERROR',message:'Order not found'}});}if(o.rows[0].currency!=='INR'||Number(o.rows[0].total)!==event.data.amount){await client.query('ROLLBACK');return reply.code(409).send({error:{code:'REQUEST_ERROR',message:'Payment amount does not match order total in INR'}});}
   await client.query("INSERT INTO payments(order_id,status) VALUES($1,'SUCCEEDED') ON CONFLICT(order_id) DO UPDATE SET status='SUCCEEDED'",[event.data.order_id]);await client.query('COMMIT');return {received:true,duplicate:false};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 });
}
