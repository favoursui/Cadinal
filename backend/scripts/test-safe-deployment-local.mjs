// Fixed localhost-only rehearsal. Synthetic Anvil wallets, no private keys or public transactions.
import assert from 'node:assert/strict';
import {createPublicClient,createWalletClient,http,concat,encodeFunctionData,parseAbi,zeroAddress} from 'viem';
import {buildSafePlan,loadSafeArtifacts} from './lib/safe-plan.mjs';
import {preflightSafeStep} from './lib/safe-preflight.mjs';
import {verifySafeDeployment} from './lib/verify-safe-deployment.mjs';
import {checkSafeReceipt} from './serve-safe-deployment.mjs';
import {prepareControlProposal,validateControlSignature,prepareControlExecution,verifyControlExecution} from './lib/safe-control.mjs';
const transport=http('http://127.0.0.1:18548',{timeout:10000,retryCount:0});
const client=createPublicClient({transport,cacheTime:0,pollingInterval:100});
assert.match(await client.request({method:'web3_clientVersion'}),/^anvil\//);assert.equal(await client.getChainId(),19480);
const accounts=await client.request({method:'eth_accounts'});assert.ok(accounts.length>=3);
const [deployer]=accounts,owners=accounts.slice(0,3),artifacts=loadSafeArtifacts();
const snapshot=await client.request({method:'evm_snapshot'});
try {
 await client.request({method:'evm_setNextBlockTimestamp',params:[Math.floor(Date.now()/1000)]});
 await client.request({method:'anvil_mine',params:['0x1']});
 const plan=buildSafePlan({chainId:19480,deployer,owners,threshold:2,nonce:String(await client.getTransactionCount({address:deployer})),saltNonce:'0'},artifacts);
 const hashes=[];
 for(let i=0;i<3;i++){
  const step=await preflightSafeStep(client,plan,artifacts,i);
  const hash=await client.request({method:'eth_sendTransaction',params:[step.transaction]});
  assert.equal((await client.waitForTransactionReceipt({hash})).status,'success');hashes.push(hash);
  await client.request({method:'anvil_mine',params:['0x2']});
  assert.equal((await checkSafeReceipt(client,plan,i,hash)).state,'confirmed');
 }
 const verified=await verifySafeDeployment(client,plan,artifacts,hashes);assert.equal(verified.status,'safe-deployment-checks-passed');
 const proposal=await prepareControlProposal(client,plan,artifacts,verified);
 const safe=plan.predictedAddresses.safe;
 const types={SafeTx:[{name:'to',type:'address'},{name:'value',type:'uint256'},{name:'data',type:'bytes'},{name:'operation',type:'uint8'},{name:'safeTxGas',type:'uint256'},{name:'baseGas',type:'uint256'},{name:'gasPrice',type:'uint256'},{name:'gasToken',type:'address'},{name:'refundReceiver',type:'address'},{name:'nonce',type:'uint256'}]};
 const message={to:deployer,value:0n,data:'0x',operation:0,safeTxGas:0n,baseGas:0n,gasPrice:0n,gasToken:zeroAddress,refundReceiver:zeroAddress,nonce:0n};
 const signatures=[];
 for(const account of owners.slice(0,2))signatures.push({account,signature:await createWalletClient({account,transport}).signTypedData({domain:{chainId:19480,verifyingContract:safe},types,primaryType:'SafeTx',message})});
 for(const item of signatures)assert.equal((await validateControlSignature(client,plan,artifacts,verified,item.signature)).owner.toLowerCase(),item.account.toLowerCase());
 await assert.rejects(()=>prepareControlExecution(client,plan,artifacts,verified,[signatures[0].signature,signatures[0].signature]));
 const prepared=await prepareControlExecution(client,plan,artifacts,verified,signatures.map(item=>item.signature));
 assert.equal(prepared.singleSignatureRejected,true);assert.equal(prepared.safeTxHash,proposal.safeTxHash);
 signatures.sort((a,b)=>a.account.toLowerCase().localeCompare(b.account.toLowerCase()));
 const abi=parseAbi(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) returns (bool success)','function nonce() view returns (uint256)']);
 const args=signatures=>[deployer,0n,'0x',0,0n,0n,0n,zeroAddress,zeroAddress,signatures];
 await assert.rejects(()=>client.simulateContract({address:safe,abi,functionName:'execTransaction',args:args(signatures[0].signature),account:deployer}));
 const both=concat(signatures.map(item=>item.signature));
 assert.equal((await client.simulateContract({address:safe,abi,functionName:'execTransaction',args:args(both),account:deployer})).result,true);
 const hash=await client.request({method:'eth_sendTransaction',params:[prepared.transaction]});
 assert.equal((await client.waitForTransactionReceipt({hash})).status,'success');assert.equal(await client.readContract({address:safe,abi,functionName:'nonce'}),1n);
 assert.equal((await verifyControlExecution(client,plan,artifacts,verified,hash)).state,'confirming');
 await client.request({method:'anvil_mine',params:['0x2']});
 const control=await verifyControlExecution(client,plan,artifacts,verified,hash);assert.equal(control.status,'safe-control-checks-passed');assert.equal(control.limitations.operationalSigningValidated,true);assert.equal(control.limitations.signerCustodyVerified,false);assert.equal(control.signersValidated.length,2);
 const actualReceipt=await client.getTransactionReceipt({hash});
 await assert.rejects(()=>verifyControlExecution({...client,getTransactionReceipt:async()=>({...actualReceipt,logs:[]})},plan,artifacts,verified,hash));
 await assert.rejects(()=>prepareControlProposal(client,plan,artifacts,verified));
 await assert.rejects(()=>verifySafeDeployment(client,plan,artifacts,hashes));
 console.log('Local Safe rehearsal passed: three deployments, canonical receipts, initial state, one signature rejected, two signatures executed. Synthetic wallets only.');
}finally{assert.equal(await client.request({method:'evm_revert',params:[snapshot]}),true);}
