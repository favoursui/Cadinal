import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {request} from 'node:http';
import {namedRouterConfig,createNamedRouterServer} from './serve-cadinal-router.mjs';
import {namedRouterPlan,reconstructNamedPlan} from './lib/named-router.mjs';
const artifact=JSON.parse(readFileSync(new URL('../contracts/artifacts/cadinal-router/CadinalRouter.json',import.meta.url))),c=namedRouterConfig(),plan=namedRouterPlan(c,artifact,'8');
test('router plan fixes the existing factory and constructor and rejects substitutions',()=>{
 assert.equal(plan.factory,c.factory);assert.equal(plan.transactions.length,1);assert.equal(plan.transactions[0].transaction.value,'0');
 for(const patch of [{factory:c.deployer},{wrappedNative:c.deployer},{nonce:'9'},{creationCodeHash:'0x00'},{deployer:c.factory}])assert.throws(()=>reconstructNamedPlan(c,artifact,{...plan,...patch}));
 assert.throws(()=>namedRouterPlan(c,{...artifact,bytecode:'0x00'},'8'));
 for(const n of ['-1','1.2','9007199254740991'])assert.throws(()=>namedRouterPlan(c,artifact,n));
});
test('router server rejects cross-origin access, transaction mutations and arbitrary parameters',async()=>{
 let rpc=0;const client=new Proxy({}, {get(){rpc++;throw Error('Unexpected RPC');}}),server=createNamedRouterServer(client,c,artifact,plan);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const ask=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,headers:{host:'127.0.0.1:18744',...headers}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});
 try{assert.equal(await ask('/'),200);assert.equal(await ask('/plan'),200);assert.equal(await ask('/app.js'),200);assert.equal(await ask('/plan',{origin:'https://example.com'}),403);assert.equal(await ask('/plan',{host:'example.com'}),403);assert.equal(await ask('/plan',{'sec-fetch-site':'cross-site'}),403);assert.equal(await ask('/preflight?step=0',{},'POST'),405);
 for(const path of ['/preflight?step=1','/preflight?step=0&step=0','/preflight?step=0&factory=bad','/receipt?step=0&hash=bad','/verify?hashes=bad'])assert.equal(await ask(path),400);assert.equal(await ask('/rpc'),404);assert.equal(rpc,0);
 }finally{await new Promise(r=>server.close(r));}
});
