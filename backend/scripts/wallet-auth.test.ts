import assert from 'node:assert/strict';
import {test} from 'node:test';
import Fastify from 'fastify';
import {privateKeyToAccount} from 'viem/accounts';
import {registerWalletAuth,type AuthStore} from '../apps/api/src/services/wallet-auth.js';
const account=privateKeyToAccount(`0x${'11'.repeat(32)}`),other=privateKeyToAccount(`0x${'22'.repeat(32)}`);
const origin='https://cardinal.example';
class Memory implements AuthStore {
 values=new Map<string,string>();
 async get(k:string){return this.values.get(k)??null;}
 async take(k:string){const v=this.values.get(k)??null;this.values.delete(k);return v;}
 async put(k:string,v:string){this.values.set(k,v);}
 async delete(k:string){this.values.delete(k);}
}
async function setup(){let now=Date.now();const store=new Memory(),app=Fastify();registerWalletAuth(app,store,origin,'test:',()=>now);await app.ready();return {app,store,advance:(ms:number)=>{now+=ms;}};}
const cookie=(response:{cookies:{name:string;value:string}[]},name:string)=>{const c=response.cookies.find(c=>c.name===name);assert.ok(c);return `${c.name}=${c.value}`;};
test('sign-in binds a one-time browser challenge and rotates/revokes secure sessions',async()=>{
 const {app,store}=await setup();try{
  const challenge=await app.inject({method:'POST',url:'/v1/auth/challenge',headers:{origin},payload:{address:account.address}});
  assert.equal(challenge.statusCode,200);const cc=cookie(challenge,'__Host-cardinal-challenge');
  assert.match(String(challenge.headers['set-cookie']),/HttpOnly; SameSite=Lax/);assert.match(String(challenge.headers['set-cookie']),/Secure/);
  const message=challenge.json().message,signature=await account.signMessage({message});
  const verify=()=>app.inject({method:'POST',url:'/v1/auth/verify',headers:{origin,cookie:cc},payload:{message,signature}});
  const results=await Promise.all([verify(),verify()]);assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,401]);
  const sessionCookie=cookie(results.find(r=>r.statusCode===200)!,'__Host-cardinal-session');
  assert.ok([...store.values.keys()].every(k=>!k.includes(sessionCookie.split('=')[1]!)));
  const session=await app.inject({url:'/v1/auth/session',headers:{origin,cookie:sessionCookie}});assert.equal(session.json().address,account.address);
  const next=await app.inject({method:'POST',url:'/v1/auth/challenge',headers:{origin},payload:{address:account.address}});
  const message2=next.json().message;
  const rotated=await app.inject({method:'POST',url:'/v1/auth/verify',headers:{origin,cookie:`${cookie(next,'__Host-cardinal-challenge')}; ${sessionCookie}`},payload:{message:message2,signature:await account.signMessage({message:message2})}});
  assert.equal(rotated.statusCode,200);assert.equal((await app.inject({url:'/v1/auth/session',headers:{origin,cookie:sessionCookie}})).statusCode,401);
  const current=cookie(rotated,'__Host-cardinal-session');
  assert.equal((await app.inject({method:'POST',url:'/v1/auth/logout',headers:{origin,cookie:current},payload:{}})).statusCode,200);
  assert.equal((await app.inject({url:'/v1/auth/session',headers:{origin,cookie:current}})).statusCode,401);
 }finally{await app.close();}
});
test('rejects cross-origin requests, missing browser cookie, changed message and wrong signer',async()=>{
 const {app}=await setup();try{
  for(const badOrigin of [undefined,'https://attacker.example'])assert.equal((await app.inject({method:'POST',url:'/v1/auth/challenge',headers:badOrigin?{origin:badOrigin}:{},payload:{address:account.address}})).statusCode,403);
  for(const kind of ['cookie','message','signer']){
   const challenge=await app.inject({method:'POST',url:'/v1/auth/challenge',headers:{origin},payload:{address:account.address}});
   const message=challenge.json().message+(kind==='message'?'changed':'');
   const signature=await (kind==='signer'?other:account).signMessage({message});
   const result=await app.inject({method:'POST',url:'/v1/auth/verify',headers:{origin,...(kind==='cookie'?{}:{cookie:cookie(challenge,'__Host-cardinal-challenge')})},payload:{message,signature}});
   assert.equal(result.statusCode,401);
  }
 }finally{await app.close();}
});
test('challenge and session expiry enforced even if storage returns expired records',async()=>{
 const {app,advance}=await setup();try{
  const challenge=await app.inject({method:'POST',url:'/v1/auth/challenge',headers:{origin},payload:{address:account.address}});
  const message=challenge.json().message;advance(300001);
  assert.equal((await app.inject({method:'POST',url:'/v1/auth/verify',headers:{origin,cookie:cookie(challenge,'__Host-cardinal-challenge')},payload:{message,signature:await account.signMessage({message})}})).statusCode,401);
  const next=await app.inject({method:'POST',url:'/v1/auth/challenge',headers:{origin},payload:{address:account.address}});
  const m=next.json().message;
  const verified=await app.inject({method:'POST',url:'/v1/auth/verify',headers:{origin,cookie:cookie(next,'__Host-cardinal-challenge')},payload:{message:m,signature:await account.signMessage({message:m})}});
  advance(8*60*60*1000+1);
  assert.equal((await app.inject({url:'/v1/auth/session',headers:{origin,cookie:cookie(verified,'__Host-cardinal-session')}})).statusCode,401);
 }finally{await app.close();}
});
test('storage errors never create an authenticated session',async()=>{
 const {app,store}=await setup();try{store.put=async()=>{throw new Error('offline');};assert.equal((await app.inject({method:'POST',url:'/v1/auth/challenge',headers:{origin},payload:{address:account.address}})).statusCode,500);}finally{await app.close();}
});
