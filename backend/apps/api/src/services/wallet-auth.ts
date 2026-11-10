import { createHash, randomBytes } from 'node:crypto';
import { getAddress, verifyMessage, type Hex } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import type { Redis } from 'ioredis';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface AuthStore {
  get(key:string):Promise<string|null>;
  take(key:string):Promise<string|null>;
  put(key:string,value:string,ttl:number):Promise<void>;
  delete(key:string):Promise<void>;
}
export function redisAuthStore(redis:Redis):AuthStore {
 return {get:key=>redis.get(key),take:key=>redis.getdel(key),put:async(key,value,ttl)=>{await redis.set(key,value,'EX',ttl);},delete:async key=>{await redis.del(key);}};
}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('hex');
const validToken=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const AUTH_STATEMENT='Sign in to Cardinal Exchange. This proves wallet ownership and does not authorize transactions or cost gas.';
export function registerWalletAuth(app:FastifyInstance,store:AuthStore,origin:string,prefix:string,now=Date.now) {
 const url=new URL(origin);
 if(url.origin!==origin || (url.protocol!=='https:' && !(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))))throw new Error('INVALID_AUTH_ORIGIN');
 const secure=url.protocol==='https:';
 const sessionName=secure?'__Host-cardinal-session':'cardinal-session';
 const challengeName=secure?'__Host-cardinal-challenge':'cardinal-challenge';
 const namespace=`${prefix}auth:${digest(origin)}:`;
 const key=(type:string,token:string)=>`${namespace}${type}:${digest(token)}`;
 const cookie=(name:string,value:string,seconds:number)=>`${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure?'; Secure':''}`;
 const readCookie=(request:FastifyRequest,name:string)=>{
  const values=(request.headers.cookie??'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(`${name}=`));
  return values.length===1?values[0]!.slice(name.length+1):'';
 };
 const guard=async(request:FastifyRequest,reply:FastifyReply)=>{
  if(request.headers.origin!==origin)return reply.code(403).send({error:'AUTH_ORIGIN_REJECTED'});
 };
 const options={onRequest:guard,config:{rateLimit:{max:10,timeWindow:'1 minute'}}};
 const sessionKey=(request:FastifyRequest)=>{const token=readCookie(request,sessionName);return validToken(token)?key('session',token):undefined;};
 app.post<{Body:{address:string}}>('/v1/auth/challenge',{...options,schema:{body:{type:'object',additionalProperties:false,required:['address'],properties:{address:{type:'string',pattern:'^0x[0-9a-fA-F]{40}$'}}}}},async(request,reply)=>{
  const address=getAddress(request.body.address);
  const previous=readCookie(request,challengeName);if(validToken(previous))await store.delete(key('challenge',previous));
  const token=secret(),expiresAt=now()+300_000;
  const message=createSiweMessage({address,chainId:19480,domain:url.host,scheme:url.protocol.slice(0,-1),uri:origin,version:'1',nonce:secret(),statement:AUTH_STATEMENT,issuedAt:new Date(now()),expirationTime:new Date(expiresAt)});
  await store.put(key('challenge',token),JSON.stringify({address,message,expiresAt}),300);
  reply.header('Set-Cookie',cookie(challengeName,token,300));
  return {message,expiresAt};
 });
 app.post<{Body:{message:string;signature:Hex}}>('/v1/auth/verify',{...options,schema:{body:{type:'object',additionalProperties:false,required:['message','signature'],properties:{message:{type:'string',minLength:1,maxLength:2048},signature:{type:'string',pattern:'^0x[0-9a-fA-F]{130}$'}}}}},async(request,reply)=>{
  const token=readCookie(request,challengeName);
  const raw=validToken(token)?await store.take(key('challenge',token)):null;
  reply.header('Set-Cookie',cookie(challengeName,'',0));
  if(!raw)return reply.code(401).send({error:'CHALLENGE_EXPIRED_OR_USED'});
  const challenge=JSON.parse(raw) as {address:Hex;message:string;expiresAt:number};
  // Compare the exact server-issued message, binding nonce, chain, origin and time.
  if(challenge.expiresAt<=now()||challenge.message!==request.body.message)return reply.code(401).send({error:'INVALID_SIGN_IN'});
  let verified=false;
  try {verified=await verifyMessage({address:challenge.address,message:challenge.message,signature:request.body.signature});} catch { /* Invalid signatures never create sessions. */ }
  if(!verified)return reply.code(401).send({error:'INVALID_SIGNATURE'});
  const previous=sessionKey(request);if(previous)await store.delete(previous);
  const session=secret(),expiresAt=now()+8*60*60*1000;
  await store.put(key('session',session),JSON.stringify({address:challenge.address,chainId:19480,expiresAt}),8*60*60);
  reply.header('Set-Cookie',[cookie(challengeName,'',0),cookie(sessionName,session,8*60*60)]);
  return {address:challenge.address,chainId:19480,expiresAt};
 });
 app.get('/v1/auth/session',{onRequest:guard},async(request,reply)=>{
  const id=sessionKey(request),raw=id?await store.get(id):null;
  if(!raw)return reply.code(401).send({error:'NOT_SIGNED_IN'});
  const session=JSON.parse(raw) as {address:string;chainId:number;expiresAt:number};
  if(session.expiresAt<=now()){if(id)await store.delete(id);return reply.code(401).send({error:'SESSION_EXPIRED'});}
  return session;
 });
 app.post('/v1/auth/logout',options,async(request,reply)=>{
  const id=sessionKey(request);if(id)await store.delete(id);
  const challenge=readCookie(request,challengeName);if(validToken(challenge))await store.delete(key('challenge',challenge));
  reply.header('Set-Cookie',[cookie(sessionName,'',0),cookie(challengeName,'',0)]);
  return {signedOut:true};
 });
}
