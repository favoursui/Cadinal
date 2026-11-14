// Local-only deployment verification integration. No public RPC or private keys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, keccak256 } from 'viem';
import './prepare-amm-artifacts.mjs';
import { buildDeploymentPlan } from './lib/deployment-plan.mjs';
import {preflightAmmStep,checkAmmReceipt} from './lib/amm-preflight.mjs';
import { verifyDeployment } from './lib/verify-deployment.mjs';
const transport=http('http://127.0.0.1:18546',{timeout:8000,retryCount:0});
const client=createPublicClient({transport,cacheTime:0});
assert.match(await client.request({method:'web3_clientVersion'}),/^anvil\//);
assert.equal(await client.getChainId(),19480);
const [account]=await client.request({method:'eth_accounts'});
const wallet=createWalletClient({account,transport});
const snapshot=await client.request({method:'evm_snapshot'});
const receipt=async hash=>{const result=await client.waitForTransactionReceipt({hash});assert.equal(result.status,'success');return result;};
try {
  await client.request({method:"evm_setNextBlockTimestamp",params:[Math.floor(Date.now()/1000)]});
  await client.request({method:"anvil_mine",params:["0x1"]});
  // Dummy STOP contract used only as a local authority/wrapped-address fixture.
  // It is not a multisig or wrapped token and is never a public deployment candidate.
  const fixture=await receipt(await wallet.sendTransaction({chain:null,data:'0x6001600c60003960016000f300'}));
  const wrapped={address:fixture.contractAddress,codeHash:keccak256('0x00')};
  const artifacts=JSON.parse(readFileSync(new URL('../contracts/artifacts/upstream.json',import.meta.url),'utf8'));
  const plan=buildDeploymentPlan({chainId:19480,deployer:account,feeAuthority:wrapped.address,nonce:String(await client.getTransactionCount({address:account}))},artifacts,wrapped.address);
  const hashes=[];
  let authorityChecks=0;const checkAuthority=async()=>{authorityChecks++;};
  await assert.rejects(()=>preflightAmmStep(client,plan,artifacts,wrapped,1,undefined,checkAuthority));
  await assert.rejects(()=>preflightAmmStep(client,plan,artifacts,wrapped,0,undefined,async()=>{throw Error('authority failed');}));
  await assert.rejects(()=>preflightAmmStep({...client,getBalance:async()=>0n},plan,artifacts,wrapped,0,undefined,checkAuthority));
  await assert.rejects(()=>preflightAmmStep(client,{...plan,feeAuthority:account},artifacts,wrapped,0,undefined,checkAuthority));
  for(let i=0;i<2;i++){
    const prepared=await preflightAmmStep(client,plan,artifacts,wrapped,i,hashes[0],checkAuthority);
    const hash=await client.request({method:'eth_sendTransaction',params:[prepared.transaction]});await receipt(hash);hashes.push(hash);
    assert.equal((await checkAmmReceipt(client,plan,i,hash)).state,'confirming');
    await client.request({method:'anvil_mine',params:['0x2']});
    assert.equal((await checkAmmReceipt(client,plan,i,hash)).state,'confirmed');
    await assert.rejects(()=>preflightAmmStep(client,plan,artifacts,wrapped,i,hashes[0],checkAuthority));
  }
  assert.ok(authorityChecks>=2);
  await assert.rejects(()=>checkAmmReceipt(client,plan,0,hashes[1]));
  await client.request({method:'anvil_mine',params:['0x2']});
  const result=await verifyDeployment(client,plan,artifacts,wrapped,hashes);
  assert.equal(result.status,'deployment-checks-passed');
  console.log(JSON.stringify({status:'passed',scope:'localhost synthetic fixtures',checks:['exact creation transactions','predicted addresses','constructor runtime comparison','initial admin and router state','canonical receipts'],deployments:result.deployments},null,2));
} finally {assert.equal(await client.request({method:'evm_revert',params:[snapshot]}),true);}
