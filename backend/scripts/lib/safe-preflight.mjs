import { isDeepStrictEqual } from 'node:util';
import { formatEther, keccak256, toHex } from 'viem';
import { buildSafePlan } from './safe-plan.mjs';
const requireValue=(condition,message)=>{if(!condition)throw new Error(message);};
export function reconstructSafePlan(plan,artifacts) {
  const expected=buildSafePlan({chainId:plan.chainId,deployer:plan.deployer,owners:plan.owners,threshold:plan.threshold,nonce:plan.nonce,saltNonce:plan.saltNonce},artifacts);
  for(const key of Object.keys(expected))requireValue(isDeepStrictEqual(plan[key],expected[key]),`Safe plan mismatch: ${key}`);
  return expected;
}
export async function preflightSafeStep(client,plan,artifacts,index,now=Date.now) {
  const expected=reconstructSafePlan(plan,artifacts);
  requireValue(Number.isInteger(index)&&index>=0&&index<3,'Invalid deployment step');
  requireValue(await client.getChainId()===19480,'RPC chain mismatch');
  const snapshot=await client.getBlock();
  requireValue(snapshot.number!==null&&snapshot.hash&&snapshot.timestamp>=BigInt(Math.floor(now()/1000)-120)&&snapshot.timestamp<=BigInt(Math.floor(now()/1000)+15),'Missing or stale RPC snapshot');
  const blockNumber=snapshot.number,step=expected.transactions[index],tx=step.transaction;
  const [nonce,pendingNonce,balance,gasPrice,codes,ownerCodes]=await Promise.all([
    client.getTransactionCount({address:expected.deployer,blockNumber}),client.getTransactionCount({address:expected.deployer,blockTag:'pending'}),
    client.getBalance({address:expected.deployer,blockNumber}),client.getGasPrice(),
    Promise.all(expected.transactions.map(item=>client.getCode({address:item.predictedAddress,blockNumber}))),
    Promise.all(expected.owners.map(address=>client.getCode({address,blockNumber}))),
  ]);
  requireValue(BigInt(nonce)===BigInt(tx.nonce)&&pendingNonce===nonce,'Deployer nonce changed or a transaction is pending. Verify previous transactions before continuing.');
  requireValue(ownerCodes.every(code=>!code||code==='0x'),'This deployment supports ordinary EOA owner wallets only');
  const names=['SafeL2','SafeProxyFactory','SafeProxy'];
  for(let i=0;i<3;i++) {
    if(i<index)requireValue(codes[i]&&codes[i]!=='0x'&&keccak256(codes[i])===expected.runtimeCodeHashes[names[i]],'Previous deployment runtime mismatch');
    else requireValue(!codes[i]||codes[i]==='0x','A planned contract address already has code. Verify its deployment before continuing.');
  }
  // The proxy call is simulated only after both dependencies exist on this chain.
  const request={account:expected.deployer,...(tx.to?{to:tx.to}:{}),data:tx.data,value:0n,blockNumber};
  const [estimate,simulation]=await Promise.all([client.estimateGas(request),client.call(request)]);
  requireValue(estimate>0n&&estimate<=12000000n&&gasPrice>0n,'Invalid gas estimate');
  if(index<2)requireValue(simulation.data&&keccak256(simulation.data)===expected.runtimeCodeHashes[names[index]],'Constructor simulation runtime mismatch');
  else requireValue(simulation.data?.toLowerCase()===`0x${'0'.repeat(24)}${expected.predictedAddresses.safe.slice(2).toLowerCase()}`,'Simulated Safe address mismatch');
  const gas=(estimate*125n+99n)/100n,price=(gasPrice*125n+99n)/100n;
  requireValue(balance>=gas*price,'Insufficient QMS for this deployment step gas budget');
  requireValue((await client.getBlock({blockNumber})).hash===snapshot.hash,'RPC snapshot changed. Retry the preflight.');
  requireValue(await client.getTransactionCount({address:expected.deployer,blockTag:'pending'})===nonce,'Deployer nonce changed during preflight');
  return {step:step.step,maximumGasCostQms:formatEther(gas*price),snapshot:{blockNumber:blockNumber.toString(),blockHash:snapshot.hash},
    transaction:{chainId:'0x4c18',from:tx.from,...(tx.to?{to:tx.to}:{}),data:tx.data,nonce:toHex(BigInt(tx.nonce)),value:'0x0',gas:toHex(gas),gasPrice:toHex(price)}};
}
