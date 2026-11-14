import assert from 'node:assert/strict';
import {test} from 'node:test';
import {decodeFunctionData,zeroAddress} from 'viem';
import {readFileSync} from 'node:fs';
import {buildSafePlan,loadSafeArtifacts,SAFE_ABI,validateSafeOwners} from './lib/safe-plan.mjs';
import {preflightSafeStep} from './lib/safe-preflight.mjs';
const owners=JSON.parse(readFileSync(new URL('../docs/deployment/safe-owners.qms-testnet.json',import.meta.url),'utf8'));
const config={...owners,nonce:'0',saltNonce:'0'},artifacts=loadSafeArtifacts();
test('public owner configuration creates an atomic chain-specific 2-of-3 Safe plan',()=>{
 const p=buildSafePlan(config,artifacts);
 assert.equal(p.threshold,2);assert.equal(p.owners.length,3);assert.equal(p.transactions[0].transaction.to,undefined);assert.equal(p.transactions[1].transaction.to,undefined);
 assert.deepEqual(p.transactions.map(s=>s.transaction.nonce),['0','1','2']);
 const call=decodeFunctionData({abi:SAFE_ABI,data:p.transactions[2].transaction.data});
 assert.equal(call.functionName,'createChainSpecificProxyWithNonce');assert.equal(call.args[0],p.predictedAddresses.singleton);
 const setup=decodeFunctionData({abi:SAFE_ABI,data:p.initializer});
 assert.deepEqual(setup.args,[p.owners,2n,zeroAddress,'0x',zeroAddress,zeroAddress,0n,zeroAddress]);
 assert.equal(p.transactions[2].transaction.to,p.predictedAddresses.proxyFactory);
 assert.notEqual(buildSafePlan({...config,nonce:'1'},artifacts).predictedAddresses.safe,p.predictedAddresses.safe);
 assert.notEqual(buildSafePlan({...config,saltNonce:'1'},artifacts).predictedAddresses.safe,p.predictedAddresses.safe);
});
test('rejects unsupported chain, weak threshold, duplicate/invalid owners, extra keys and unsafe nonce',()=>{
 for(const patch of [{chainId:1},{threshold:1},{owners:[config.owners[0],config.owners[0],config.owners[2]]},{owners:[zeroAddress,...config.owners.slice(1)]},{owners:['0x0000000000000000000000000000000000000001',...config.owners.slice(1)]},{nonce:'-1'},{nonce:'9007199254740990'},{saltNonce:String(2n**256n)},{privateKey:'never accepted'}])assert.throws(()=>buildSafePlan({...config,...patch},artifacts));
 assert.throws(()=>validateSafeOwners({...owners,privateKey:'never accepted'}));
 const changed=structuredClone(artifacts);changed.SafeL2.bytecode='0x00';assert.throws(()=>buildSafePlan(config,changed));
});
const block={number:100n,hash:'0x'+'aa'.repeat(32),timestamp:BigInt(Math.floor(Date.now()/1000))};
function rpc(p,index){return {getChainId:async()=>19480,getBlock:async()=>block,getTransactionCount:async()=>index,getBalance:async()=>10n**18n,getGasPrice:async()=>1n,getCode:async({address})=>{const i=p.transactions.findIndex(s=>s.predictedAddress===address);return i>=0&&i<index?artifacts[['SafeL2','SafeProxyFactory','SafeProxy'][i]].deployedBytecode:'0x';},estimateGas:async()=>100000n,call:async()=>({data:index<2?artifacts[['SafeL2','SafeProxyFactory'][index]].deployedBytecode:`0x${'0'.repeat(24)}${p.predictedAddresses.safe.slice(2).toLowerCase()}`})};}
test('each unsigned step requires current nonce, prior code, simulation, gas funding and canonical snapshot',async()=>{
 const p=buildSafePlan(config,artifacts);
 for(let i=0;i<3;i++){const result=await preflightSafeStep(rpc(p,i),p,artifacts,i);assert.equal(result.transaction.nonce,`0x${i}`);assert.equal(result.transaction.chainId,'0x4c18');assert.equal(result.transaction.data,p.transactions[i].transaction.data);}
 for(const overrides of [{getChainId:async()=>1},{getTransactionCount:async()=>8},{getBalance:async()=>0n},{getCode:async()=>artifacts.SafeL2.deployedBytecode},{call:async()=>({data:'0x00'})},{getBlock:async()=>({...block,timestamp:0n})}])await assert.rejects(()=>preflightSafeStep({...rpc(p,0),...overrides},p,artifacts,0));
 await assert.rejects(()=>preflightSafeStep({...rpc(p,2),getCode:async()=>undefined},p,artifacts,2));
 await assert.rejects(()=>preflightSafeStep(rpc(p,0),{...p,threshold:1},artifacts,0));
});
