import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {request} from 'node:http';
import {buildDeploymentPlan} from './lib/cadinal-amm-plan.mjs';
import {createAmmServer} from './serve-cadinal-amm.mjs';
const artifacts=Object.fromEntries(['CadinalFactory','CadinalPair','CadinalRouter'].map(name=>[name,JSON.parse(readFileSync(new URL('../contracts/artifacts/cadinal-amm/'+name+'.json',import.meta.url))).bytecode]));
const wrapped={address:'0x0000000000000000000000000000000000000003'};
const plan=buildDeploymentPlan({chainId:19480,deployer:'0x0000000000000000000000000000000000000001',feeAuthority:'0x0000000000000000000000000000000000000002',nonce:'0'},artifacts,wrapped.address);
test('AMM server rejects mutations, cross-origin requests, arbitrary RPC and malformed step inputs',async()=>{
 let rpc=0;const client=new Proxy({}, {get(){rpc++;throw Error('Unexpected RPC');}});
 const server=createAmmServer(client,plan,artifacts,wrapped,async()=>{throw Error('No authority');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const ask=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,headers:{host:'127.0.0.1:18745',...headers}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();});
 try{assert.equal(await ask('/'),200);assert.equal(await ask('/plan'),200);assert.equal(await ask('/app.js'),200);
 assert.equal(await ask('/plan',{origin:'https://example.com'}),403);assert.equal(await ask('/plan',{host:'example.com'}),403);assert.equal(await ask('/plan',{'sec-fetch-site':'cross-site'}),403);
 assert.equal(await ask('/plan',{},'POST'),405);assert.equal(await ask('/rpc'),404);
 for(const path of ['/preflight?step=2','/preflight?step=1','/preflight?step=0&step=0','/preflight?step=0&to=0x1','/receipt?step=0&hash=0x1','/verify?hashes=0x1'])assert.equal(await ask(path),400);
 assert.equal(rpc,0);
 }finally{await new Promise(r=>server.close(r));}
});
