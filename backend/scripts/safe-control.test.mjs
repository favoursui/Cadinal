import assert from 'node:assert/strict';
import {test} from 'node:test';
import {privateKeyToAccount} from 'viem/accounts';
import {hashTypedData,zeroAddress} from 'viem';
import {buildSafePlan,loadSafeArtifacts} from './lib/safe-plan.mjs';
import {controlTypedData,controlDeploymentHashes,recoverControlSigners} from './lib/safe-control.mjs';
// Public synthetic test keys only; never used on a public network.
const accounts=[1,2,3,4].map(n=>privateKeyToAccount('0x'+n.toString(16).padStart(64,'0')));
const plan=buildSafePlan({chainId:19480,deployer:accounts[0].address,owners:accounts.slice(0,3).map(a=>a.address),threshold:2,nonce:'0',saltNonce:'0'},loadSafeArtifacts());
const typed=controlTypedData(plan);
test('control test is bound to QMS, this Safe, nonce zero and a zero-value ordinary call',()=>{
 assert.equal(typed.domain.chainId,19480);assert.equal(typed.domain.verifyingContract,plan.predictedAddresses.safe);assert.equal(typed.message.to,plan.deployer);
 assert.deepEqual(typed.message,{to:plan.deployer,value:'0',data:'0x',operation:0,safeTxGas:'0',baseGas:'0',gasPrice:'0',gasToken:zeroAddress,refundReceiver:zeroAddress,nonce:'0'});
 assert.notEqual(hashTypedData(typed),hashTypedData({...typed,domain:{...typed.domain,chainId:1}}));
});
test('recovers two distinct owners and sorts signatures for Safe execution',async()=>{
 const signatures=await Promise.all(accounts.slice(0,2).map(account=>account.signTypedData(typed)));
 const result=await recoverControlSigners(plan,signatures.reverse());
 assert.deepEqual(result.map(item=>item.owner.toLowerCase()),accounts.slice(0,2).map(a=>a.address.toLowerCase()).sort());
 await assert.rejects(()=>recoverControlSigners(plan,[signatures[0],signatures[0]]));
 await assert.rejects(()=>recoverControlSigners(plan,[]));
 await assert.rejects(()=>recoverControlSigners(plan,[...signatures,signatures[0]]));
 await assert.rejects(()=>recoverControlSigners(plan,['0x00']));
});
test('rejects wrong owner, network, Safe, nonce, call type, amount or destination',async()=>{
 const variants=[{...typed,domain:{...typed.domain,chainId:1}},{...typed,domain:{...typed.domain,verifyingContract:accounts[3].address}},...Object.entries({nonce:'1',operation:1,value:'1',to:accounts[3].address,data:'0x1234',gasPrice:'1'}).map(([key,value])=>({...typed,message:{...typed.message,[key]:value}}))];
 for(const variant of variants)await assert.rejects(()=>accounts[0].signTypedData(variant).then(signature=>recoverControlSigners(plan,[signature])));
 await assert.rejects(()=>accounts[3].signTypedData(typed).then(signature=>recoverControlSigners(plan,[signature])));
});
test('deployment evidence cannot substitute another Safe or owners',()=>{
 const evidence={status:'safe-deployment-checks-passed',chainId:19480,safeAddress:plan.predictedAddresses.safe,owners:plan.owners,threshold:2,evidence:plan.transactions.map((step,i)=>({step:step.step,address:step.predictedAddress,transactionHash:'0x'+String(i+1).repeat(64)}))};
 assert.equal(controlDeploymentHashes(plan,evidence).length,3);
 for(const patch of [{safeAddress:accounts[3].address},{owners:[accounts[3].address,...plan.owners.slice(1)]},{chainId:1},{threshold:1},{evidence:evidence.evidence.slice(1)}])assert.throws(()=>controlDeploymentHashes(plan,{...evidence,...patch}));
});
