// Transactions are sent exclusively to an isolated localhost Anvil fork.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createPublicClient,http,encodeFunctionData,parseAbi,getContractAddress,keccak256,encodePacked,zeroAddress,hashDomain} from 'viem';
import {readNetworkConfig} from '../dist/apps/api/src/config/network.js';
import {buildCadinalAmm} from './build-cadinal-amm.mjs';
import {buildDeploymentPlan} from './lib/cadinal-amm-plan.mjs';
import {preflightAmmStep,checkAmmReceipt} from './lib/cadinal-amm-preflight.mjs';
import {verifyDeployment} from './lib/verify-cadinal-amm.mjs';
import {QWAP} from '../dist/apps/api/src/adapters/qwap-registry.js';
const url='http://127.0.0.1:18551',client=createPublicClient({transport:http(url,{timeout:60000,retryCount:0}),cacheTime:0,pollingInterval:50});
const probe=createPublicClient({transport:http(url,{timeout:500,retryCount:0})});let occupied=false;try{await probe.getChainId();occupied=true;}catch{}assert.equal(occupied,false,'Rehearsal port occupied');
const a=await buildCadinalAmm(),artifacts=Object.fromEntries(Object.entries(a).map(([k,v])=>[k,v.bytecode]));
const child=spawn('anvil',['--host','127.0.0.1','--port','18551','--chain-id','19480','--fork-url',readNetworkConfig().rpcUrl,'--silent'],{stdio:'ignore'});
try{
 let ready=false;for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error('Fork failed');try{await probe.getChainId();ready=true;break;}catch{}await new Promise(r=>setTimeout(r,250));}assert.ok(ready);assert.match(await client.request({method:'web3_clientVersion'}),/^anvil\//);
 const deployer='0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51',authority='0xc62CB5254AD70faE291ad5Fc796065E8cFe69aAa',wrapped=QWAP.tokens[0],token=QWAP.tokens.find(t=>t.symbol==='USDC').address;
 await client.request({method:'anvil_impersonateAccount',params:[deployer]});await client.request({method:'anvil_setBalance',params:[deployer,'0x56bc75e2d63100000']});
 const block=await client.getBlock();await client.request({method:'evm_setNextBlockTimestamp',params:[Math.max(Number(block.timestamp)+1,Math.floor(Date.now()/1000))]});await client.request({method:'anvil_mine',params:['0x1']});
 const erc=parseAbi(['function balanceOf(address) view returns(uint256)','function approve(address,uint256) returns(bool)','function deposit() payable','function getPair(address,address) view returns(address)','function getThreshold() view returns(uint256)']);
 const read=(address,abi,functionName,args=[])=>client.readContract({address,abi,functionName,args});
 const checkAuthority=async()=>assert.equal(await read(authority,erc,'getThreshold'),2n);
 const oldPool='0x264ee763906d572eb48f3E30850BBf6b4540558d',oldLp=await read(oldPool,erc,'balanceOf',[deployer]);
 const plan=buildDeploymentPlan({chainId:19480,deployer,feeAuthority:authority,nonce:String(await client.getTransactionCount({address:deployer}))},artifacts,wrapped.address);
 await assert.rejects(()=>preflightAmmStep(client,{...plan,feeAuthority:deployer},artifacts,wrapped,0,undefined,checkAuthority));
 await assert.rejects(()=>preflightAmmStep({...client,getBalance:async()=>0n},plan,artifacts,wrapped,0,undefined,checkAuthority));
 assert.throws(()=>buildDeploymentPlan({chainId:19480,deployer,feeAuthority:authority,nonce:'1'},{...artifacts,CadinalPair:'0x00'},wrapped.address));
 const hashes=[];for(let i=0;i<2;i++){
  const p=await preflightAmmStep(client,plan,artifacts,wrapped,i,hashes[0],checkAuthority);const hash=await client.request({method:'eth_sendTransaction',params:[p.transaction]});hashes.push(hash);assert.equal((await client.waitForTransactionReceipt({hash})).status,'success');
  assert.equal((await checkAmmReceipt(client,plan,i,hash)).state,'confirming');await client.request({method:'anvil_mine',params:['0x2']});assert.equal((await checkAmmReceipt(client,plan,i,hash)).state,'confirmed');
 }
 assert.equal((await verifyDeployment(client,plan,artifacts,wrapped,hashes)).status,'deployment-checks-passed');await assert.rejects(()=>verifyDeployment(client,plan,artifacts,wrapped,[hashes[1],hashes[0]]));
 const {factory,router}=plan.predictedAddresses,deadline=(await client.getBlock()).timestamp+600n;
 async function send(to,abi,functionName,args=[],value=0n,from=deployer){const data=encodeFunctionData({abi,functionName,args});const gas=await client.estimateGas({account:from,to,data,value});const hash=await client.request({method:'eth_sendTransaction',params:[{from,to,data,value:'0x'+value.toString(16),gas:'0x'+(gas*2n+100000n).toString(16)}]});assert.equal((await client.waitForTransactionReceipt({hash})).status,'success');}
 // Buy rehearsal tokens on the local fork only, keeping public balances unchanged.
 await send(QWAP.router,a.CadinalRouter.abi,'swapExactETHForTokens',[1n,[wrapped.address,token],deployer,deadline],1000000000000000000n);
 await send(token,erc,'approve',[router,10000n]);await send(router,a.CadinalRouter.abi,'addLiquidityETH',[token,10000n,10000n,20000000000000000n,deployer,deadline],20000000000000000n);
 const pair=await read(factory,erc,'getPair',[wrapped.address,token]);assert.notEqual(pair.toLowerCase(),oldPool.toLowerCase());
 const ordered=[wrapped.address,token].sort((x,y)=>x.toLowerCase().localeCompare(y.toLowerCase()));const salt=keccak256(encodePacked(['address','address'],ordered));
 assert.equal(pair.toLowerCase(),getContractAddress({opcode:'CREATE2',from:factory,salt,bytecodeHash:a.CadinalPair.creationCodeHash}).toLowerCase());
 assert.equal(keccak256(await client.getCode({address:pair})),keccak256(a.CadinalPair.runtimeBytecode));
 assert.equal(await read(pair,a.CadinalPair.abi,'name'),'Cadinal LP');assert.equal(await read(pair,a.CadinalPair.abi,'symbol'),'CDNL-LP');
 assert.equal(await read(pair,a.CadinalPair.abi,'DOMAIN_SEPARATOR'),hashDomain({types:{EIP712Domain:[{name:'name',type:'string'},{name:'version',type:'string'},{name:'chainId',type:'uint256'},{name:'verifyingContract',type:'address'}]},domain:{name:'Cadinal LP',version:'1',chainId:19480,verifyingContract:pair}}));
 await assert.rejects(()=>client.simulateContract({account:deployer,address:factory,abi:a.CadinalFactory.abi,functionName:'setFeeTo',args:[deployer]}));
 await assert.rejects(()=>client.simulateContract({account:deployer,address:factory,abi:a.CadinalFactory.abi,functionName:'createPair',args:[token,wrapped.address]}));
 const before=await read(token,erc,'balanceOf',[deployer]);const amount=100000000000000n;const quote=await read(router,a.CadinalRouter.abi,'getAmountsOut',[amount,[wrapped.address,token]]);
 await send(router,a.CadinalRouter.abi,'swapExactETHForTokens',[quote[1],[wrapped.address,token],deployer,deadline],amount);assert.equal((await read(token,erc,'balanceOf',[deployer]))-before,quote[1]);
 await assert.rejects(()=>client.simulateContract({account:deployer,address:router,abi:a.CadinalRouter.abi,functionName:'swapExactETHForTokens',args:[1n,[wrapped.address,token],deployer,1n],value:amount}));
 await send(token,erc,'approve',[router,100n]);await send(router,a.CadinalRouter.abi,'swapExactTokensForETH',[100n,1n,[token,wrapped.address],deployer,deadline]);
 await send(wrapped.address,erc,'deposit',[],amount);await send(wrapped.address,erc,'approve',[router,amount]);await send(router,a.CadinalRouter.abi,'swapExactTokensForTokens',[amount,1n,[wrapped.address,token],deployer,deadline]);
 const lp=await read(pair,erc,'balanceOf',[deployer]);assert.ok(lp>0n);await send(pair,erc,'approve',[router,lp]);await send(router,a.CadinalRouter.abi,'removeLiquidityETH',[token,lp,1n,1n,deployer,deadline]);
 assert.equal(await read(pair,erc,'balanceOf',[deployer]),0n);assert.equal(await read(pair,a.CadinalPair.abi,'totalSupply'),1000n);assert.equal(await read(oldPool,erc,'balanceOf',[deployer]),oldLp);assert.equal(await read(factory,a.CadinalFactory.abi,'feeTo'),zeroAddress);
 console.log('PASS: branded deployment verification, tamper rejection, CREATE2 hash, LP branding/domain, native and ERC20 swaps, deadline/authority checks, liquidity withdrawal; existing LP untouched. No public transactions.');
}catch(e){console.error(e.shortMessage||e.stack||e.message);process.exitCode=1;}finally{child.kill('SIGTERM');}
