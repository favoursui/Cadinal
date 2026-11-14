// This harness sends only to an isolated localhost Anvil fork, never the configured public RPC.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createPublicClient,http,parseAbi} from 'viem';
import {readNetworkConfig} from '../dist/apps/api/src/config/network.js';
import {publicSeedConfig} from './serve-initial-pool.mjs';
import {seedStatus,prepareSeed,verifySeedReceipt} from './lib/initial-pool.mjs';
const probe=createPublicClient({transport:http('http://127.0.0.1:18549',{timeout:500,retryCount:0}),cacheTime:0});
let occupied=false;try{await probe.getChainId();occupied=true;}catch{}assert.equal(occupied,false,'Dedicated rehearsal port already in use');
const child=spawn('anvil',['--host','127.0.0.1','--port','18549','--chain-id','19480','--fork-url',readNetworkConfig().rpcUrl,'--silent'],{stdio:'ignore'});
const client=createPublicClient({transport:http('http://127.0.0.1:18549',{timeout:60000,retryCount:0}),cacheTime:0,pollingInterval:100});
try{
 let ready=false;for(let i=0;i<80;i++){if(child.exitCode!==null)throw Error('Local fork failed');try{await probe.getChainId();ready=true;break;}catch{}await new Promise(r=>setTimeout(r,250));}assert.ok(ready,'Local fork did not start');
 assert.match(await client.request({method:'web3_clientVersion'}),/^anvil\//);const meta=await client.request({method:'anvil_metadata'});assert.equal(meta.chainId,19480);assert.equal(meta.forkedNetwork.chainId,19480);
 const c=publicSeedConfig();await client.request({method:'anvil_impersonateAccount',params:[c.wallet]});
 const b=await client.getBlock();await client.request({method:'evm_setNextBlockTimestamp',params:[Math.max(Number(b.timestamp)+1,Math.floor(Date.now()/1000))]});await client.request({method:'anvil_mine',params:['0x1']});
 const initial=await seedStatus(client,c);assert.equal(initial.funded,true);assert.equal(initial.initialPoolAbsent,true);
 const approvalAbi=parseAbi(['function approve(address,uint256) returns (bool)']);
 // Normalize approval on this disposable fork only, so the approval branch is exercised.
 if(!initial.approvalRequired){const {encodeFunctionData}=await import('viem');const h=await client.request({method:'eth_sendTransaction',params:[{from:c.wallet,to:c.token,data:encodeFunctionData({abi:approvalAbi,functionName:'approve',args:[c.router,0n]})}]});await client.waitForTransactionReceipt({hash:h});}
 await assert.rejects(()=>prepareSeed(client,c,'deposit'));
 await assert.rejects(()=>prepareSeed({...client,getBalance:async()=>0n},c,'approval'));
 await assert.rejects(()=>prepareSeed({...client,getChainId:async()=>1},c,'approval'));
 const approve=await prepareSeed(client,c,'approval');assert.equal(approve.transaction.value,'0x0');
 const approvalHash=await client.request({method:'eth_sendTransaction',params:[approve.transaction]});assert.equal((await client.waitForTransactionReceipt({hash:approvalHash})).status,'success');
 assert.equal((await verifySeedReceipt(client,c,'approval',approvalHash)).state,'confirming');await client.request({method:'anvil_mine',params:['0x2']});assert.equal((await verifySeedReceipt(client,c,'approval',approvalHash)).approvalSufficient,true);
 assert.equal((await seedStatus(client,c)).approvalRequired,false);
 const deposit=await prepareSeed(client,c,'deposit');assert.equal(BigInt(deposit.transaction.value),c.nativeAmount);
 const hash=await client.request({method:'eth_sendTransaction',params:[deposit.transaction]});assert.equal((await client.waitForTransactionReceipt({hash})).status,'success');await client.request({method:'anvil_mine',params:['0x2']});
 const verified=await verifySeedReceipt(client,c,'deposit',hash);assert.equal(verified.status,'initial-pool-checks-passed');assert.equal(verified.lpMinted,deposit.estimatedLiquidity);assert.equal(verified.currentLpBalance,verified.lpMinted);
 assert.equal((await seedStatus(client,c)).initialPoolAbsent,false);await assert.rejects(()=>prepareSeed(client,c,'deposit'));await assert.rejects(()=>verifySeedReceipt(client,c,'deposit',approvalHash));
 const actual=await client.getTransactionReceipt({hash});await assert.rejects(()=>verifySeedReceipt({...client,getTransactionReceipt:async()=>({...actual,logs:[]})},c,'deposit',hash));
 const after=await seedStatus(client,c);assert.equal(BigInt(initial.tokenBalance)-BigInt(after.tokenBalance),c.tokenAmount);assert.equal(after.allowance,'0');
 console.log('Local fork passed: exact approval, missing-approval and funding rejection, initial pool creation, exact token spending, LP recipient/events/runtime verification, consumed allowance, duplicate seed rejection. No public transactions sent.');
}catch(e){console.error('Local initial-pool rehearsal failed:',e.shortMessage||e.message?.split('\n')[0]||'unknown error');process.exitCode=1;}finally{child.kill('SIGTERM');}
