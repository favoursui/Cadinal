// Public RPC is a read-only fork source. Transactions go only to localhost Anvil.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createPublicClient,http,encodeFunctionData,parseAbi} from 'viem';
import {readNetworkConfig} from '../dist/apps/api/src/config/network.js';
import {buildCadinalRouter} from './build-cadinal-router.mjs';
import {namedRouterConfig} from './serve-cadinal-router.mjs';
import {namedRouterPlan,preflightNamedRouter,verifyNamedRouter} from './lib/named-router.mjs';
const url='http://127.0.0.1:18550',probe=createPublicClient({transport:http(url,{timeout:500,retryCount:0}),cacheTime:0});
let occupied=false;try{await probe.getChainId();occupied=true;}catch{}assert.equal(occupied,false,'Rehearsal port occupied');
const artifact=await buildCadinalRouter();
const child=spawn('anvil',['--host','127.0.0.1','--port','18550','--chain-id','19480','--fork-url',readNetworkConfig().rpcUrl,'--silent'],{stdio:'ignore'});
const client=createPublicClient({transport:http(url,{timeout:60000,retryCount:0}),cacheTime:0,pollingInterval:100});
try{
 let ready=false;for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error('Fork failed');try{await probe.getChainId();ready=true;break;}catch{}await new Promise(r=>setTimeout(r,250));}assert.ok(ready);
 assert.match(await client.request({method:'web3_clientVersion'}),/^anvil\//);const meta=await client.request({method:'anvil_metadata'});assert.equal(meta.chainId,19480);assert.equal(meta.forkedNetwork.chainId,19480);
 const c=namedRouterConfig();await client.request({method:'anvil_impersonateAccount',params:[c.deployer]});const b=await client.getBlock();await client.request({method:'evm_setNextBlockTimestamp',params:[Math.max(Number(b.timestamp)+1,Math.floor(Date.now()/1000))]});await client.request({method:'anvil_mine',params:['0x1']});
 const plan=namedRouterPlan(c,artifact,String(await client.getTransactionCount({address:c.deployer})));
 await assert.rejects(()=>preflightNamedRouter(client,c,artifact,{...plan,nonce:'999'}));await assert.rejects(()=>preflightNamedRouter({...client,getBalance:async()=>0n},c,artifact,plan));
 const prepared=await preflightNamedRouter(client,c,artifact,plan),hash=await client.request({method:'eth_sendTransaction',params:[prepared.transaction]});await client.waitForTransactionReceipt({hash});
 assert.equal((await verifyNamedRouter(client,c,artifact,plan,hash)).state,'confirming');await client.request({method:'anvil_mine',params:['0x2']});const verified=await verifyNamedRouter(client,c,artifact,plan,hash);assert.equal(verified.status,'cadinal-router-checks-passed');assert.equal(verified.factory,c.factory);
 await assert.rejects(()=>preflightNamedRouter(client,c,artifact,plan));const actual=await client.getTransactionReceipt({hash});await assert.rejects(()=>verifyNamedRouter({...client,getTransactionReceipt:async()=>({...actual,contractAddress:c.factory})},c,artifact,plan,hash));
 const erc=parseAbi(['function approve(address,uint256) returns (bool)','function balanceOf(address) view returns (uint256)','function deposit() payable','function getPair(address,address) view returns (address)','function allPairsLength() view returns (uint256)']);
 const read=(address,functionName,args=[])=>client.readContract({address,abi:erc,functionName,args});
 async function send(to,abi,functionName,args=[],value=0n){const data=encodeFunctionData({abi,functionName,args});const gas=await client.estimateGas({account:c.deployer,to,data,value});const h=await client.request({method:'eth_sendTransaction',params:[{from:c.deployer,to,data,value:'0x'+value.toString(16),gas:'0x'+(gas*2n+100000n).toString(16)}]});assert.equal((await client.waitForTransactionReceipt({hash:h})).status,'success');}
 const router=verified.router,deadline=BigInt(Math.floor(Date.now()/1000)+600),beforeLp=await read(c.pool,'balanceOf',[c.deployer]),pairs=await read(c.factory,'allPairsLength');
 const beforeUsdc=await read(c.token,'balanceOf',[c.deployer]);const amounts=await client.readContract({address:router,abi:artifact.abi,functionName:'getAmountsOut',args:[10000000000000000n,[c.wrapped,c.token]]});
 await send(router,artifact.abi,'swapExactETHForTokens',[amounts[1]*99n/100n,[c.wrapped,c.token],c.deployer,deadline],10000000000000000n);assert.ok(await read(c.token,'balanceOf',[c.deployer])>beforeUsdc);
 await send(c.wrapped,erc,'deposit',[],20000000000000000n);await send(c.wrapped,erc,'approve',[router,20000000000000000n]);await send(c.token,erc,'approve',[router,20000n]);
 await send(router,artifact.abi,'addLiquidity',[c.wrapped,c.token,20000000000000000n,20000n,1n,1n,c.deployer,deadline]);const minted=(await read(c.pool,'balanceOf',[c.deployer]))-beforeLp;assert.ok(minted>0n);
 await send(c.pool,erc,'approve',[router,minted]);await send(router,artifact.abi,'removeLiquidity',[c.wrapped,c.token,minted,1n,1n,c.deployer,deadline]);assert.equal(await read(c.pool,'balanceOf',[c.deployer]),beforeLp);
 assert.equal((await read(c.factory,'getPair',[c.wrapped,c.token])).toLowerCase(),c.pool.toLowerCase());assert.equal(await read(c.factory,'allPairsLength'),pairs);
 console.log('Local fork passed: deployment, runtime/linkage, native swap, add/remove liquidity in the existing pool, original LP balance preserved, tamper and duplicate-deployment rejection. No public transactions sent.');
}catch(e){console.error('Router rehearsal failed: '+(e.shortMessage||e.message?.split('\n')[0]||'unknown'));process.exitCode=1;}finally{child.kill('SIGTERM');}
