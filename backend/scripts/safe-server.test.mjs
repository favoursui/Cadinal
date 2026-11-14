import assert from 'node:assert/strict';
import {test} from 'node:test';
import {request} from 'node:http';
import {readFileSync} from 'node:fs';
import {buildSafePlan,loadSafeArtifacts} from './lib/safe-plan.mjs';
import {createSafeDeploymentServer,checkSafeReceipt} from './serve-safe-deployment.mjs';
const owners=JSON.parse(readFileSync(new URL('../docs/deployment/safe-owners.qms-testnet.json',import.meta.url),'utf8'));
const artifacts=loadSafeArtifacts(),plan=buildSafePlan({...owners,nonce:'0',saltNonce:'0'},artifacts);
test('localhost signer server rejects cross-origin/host access, mutations and arbitrary RPC inputs',async()=>{
 let rpcCalls=0;const client={getChainId:async()=>{rpcCalls++;throw Error('private provider URL must not leak');}};
 const server=createSafeDeploymentServer(client,plan,artifacts);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const call=(path,headers={},method='GET')=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,headers:{host:'127.0.0.1:18741',...headers}},res=>{let body='';res.on('data',part=>body+=part);res.on('end',()=>resolve({status:res.statusCode,body,headers:res.headers}));});req.on('error',reject);req.end();});
 try {
  const index=await call('/');assert.equal(index.status,200);assert.match(index.headers['content-security-policy'],/frame-ancestors 'none'/);assert.equal(index.headers['access-control-allow-origin'],undefined);
  const response=await call('/plan');assert.equal(JSON.parse(response.body).plan.predictedAddresses.safe,plan.predictedAddresses.safe);
  for(const headers of [{host:'evil.example'},{origin:'https://evil.example'},{'sec-fetch-site':'cross-site'}])assert.equal((await call('/plan',headers)).status,403);
  assert.equal((await call('/plan',{},'POST')).status,405);
  for(const path of ['/preflight?step=3','/preflight?step=0&step=1','/preflight?step=0&rpc=https://evil.example','/receipt?step=0&hash=bad','/verify?hashes=x'])assert.equal((await call(path)).status,400);
  assert.equal((await call('/control')).status,200);assert.equal(JSON.parse((await call('/control/info')).body).configured,false);assert.equal((await call('/control/proposal')).status,412);assert.equal((await call('/control/signature',{},'GET')).status,405);assert.equal((await call('/control/result?hash=bad')).status,400);assert.equal((await call('/control/info',{origin:'https://evil.example'})).status,403);
  assert.equal((await call('/.env')).status,404);assert.equal(rpcCalls,0);
  const failed=await call('/preflight?step=0');assert.equal(failed.status,409);assert.ok(!failed.body.includes('private provider'));assert.equal(rpcCalls,1);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('receipt tracking refuses a successful unrelated transaction',async()=>{
 const hash='0x'+'ab'.repeat(32),blockHash='0x'+'cd'.repeat(32);
 const tx={hash,from:plan.deployer,nonce:0,input:'0x00',value:0n,to:null,blockNumber:1n,blockHash};
 const receipt={transactionHash:hash,from:plan.deployer,to:null,status:'success',contractAddress:plan.predictedAddresses.singleton,blockNumber:1n,blockHash};
 const client={getChainId:async()=>19480,getTransaction:async()=>tx,getTransactionReceipt:async()=>receipt};
 await assert.rejects(()=>checkSafeReceipt(client,plan,0,hash));
});
