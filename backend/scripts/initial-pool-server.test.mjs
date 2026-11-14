import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {decodeFunctionData} from 'viem';
import {createSeedServer,publicSeedConfig} from './serve-initial-pool.mjs';
import {seedAbi} from './lib/initial-pool.mjs';
test('initial-pool server exposes only the fixed bounded deposit and rejects mutation/override requests',async()=>{
 let rpc=0;const client=new Proxy({}, {get(){rpc++;throw Error('Unexpected RPC');}}),c=publicSeedConfig();
 const server=createSeedServer(client,c);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const ask=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,headers:{host:'127.0.0.1:18743',...headers}},res=>{let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,body}));});req.on('error',reject);req.end();});
 try{assert.equal((await ask('/')).status,200);const config=JSON.parse((await ask('/config')).body);assert.equal(config.nativeAmount,'20000000000000000000');assert.equal(config.tokenAmount,'10000000');const a=decodeFunctionData({abi:seedAbi,data:config.approvalData});assert.equal(a.functionName,'approve');assert.equal(a.args[0].toLowerCase(),c.router.toLowerCase());assert.equal(a.args[1],10000000n);
 assert.equal((await ask('/config',{origin:'https://example.com'})).status,403);assert.equal((await ask('/config',{host:'example.com'})).status,403);assert.equal((await ask('/config',{'sec-fetch-site':'cross-site'})).status,403);assert.equal((await ask('/prepare?kind=deposit',{},'POST')).status,405);
 for(const path of ['/status?wallet=0x1','/prepare?kind=swap','/prepare?kind=deposit&amount=1','/prepare?kind=approval&kind=deposit','/receipt?kind=deposit&hash=bad'])assert.equal((await ask(path)).status,400);assert.equal((await ask('/rpc')).status,404);assert.equal(rpc,0);
 }finally{await new Promise(r=>server.close(r));}
});
