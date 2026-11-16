import { createConfiguredClient } from '../dist/apps/api/src/config/network.js';
// Read-only preflight and unsigned creation transactions. No signing capability.
import { readFileSync, writeFileSync } from 'node:fs';
import { keccak256 } from 'viem';
import { buildDeploymentPlan, validateDeploymentConfig } from './lib/cadinal-amm-plan.mjs';
import { QWAP } from '../dist/apps/api/src/adapters/qwap-registry.js';

async function main() {
  const args=process.argv.slice(2);
  if(args.length!==4 || args[0]!=='--config' || args[2]!=='--out') throw new Error('Usage: npm run amm:plan -- --config <public-config.json> --out <new-plan.json>');
  const config=validateDeploymentConfig(JSON.parse(readFileSync(args[1],'utf8')));
  const {buildCadinalAmm}=await import('./build-cadinal-amm.mjs');
  const artifacts=Object.fromEntries(Object.entries(await buildCadinalAmm()).map(([name,a])=>[name,a.bytecode]));
  const plan=buildDeploymentPlan(config,artifacts,QWAP.tokens[0].address);
  const client=createConfiguredClient();
  const chainId=await client.getChainId();
  if(chainId!==19480) throw new Error('RPC chain mismatch');
  const block=await client.getBlock();
  if(block.number===null || block.hash===null || Math.abs(Math.floor(Date.now()/1000)-Number(block.timestamp))>120) throw new Error('Missing or stale snapshot');
  const blockNumber=block.number;
  const [nonce,pendingNonce,wrappedCode,authorityCode,deployerCode,factoryCode,routerCode,balance]=await Promise.all([
    client.getTransactionCount({address:config.deployer,blockNumber}),client.getTransactionCount({address:config.deployer,blockTag:'pending'}),
    client.getCode({address:plan.wrappedNative,blockNumber}),client.getCode({address:config.feeAuthority,blockNumber}),
    client.getCode({address:config.deployer,blockNumber}),client.getCode({address:plan.predictedAddresses.factory,blockNumber}),
    client.getCode({address:plan.predictedAddresses.router,blockNumber}),client.getBalance({address:config.deployer,blockNumber}),
  ]);
  if(BigInt(nonce)!==BigInt(config.nonce) || pendingNonce!==nonce) throw new Error('Nonce mismatch or pending deployer transactions; regenerate plan');
  if(!wrappedCode || keccak256(wrappedCode)!==QWAP.tokens[0].codeHash) throw new Error('Wrapped-native runtime identity mismatch');
  if(!authorityCode || authorityCode==='0x') throw new Error('Fee authority must be a deployed, separately reviewed multisig contract');
  if(deployerCode && deployerCode!=='0x') throw new Error('Only ordinary EOA deployers supported by this CREATE planner');
  if([factoryCode,routerCode].some(code=>code && code!=='0x')) throw new Error('Predicted deployment address already has code');
  if(balance===0n) throw new Error('Deployer has no testnet gas balance');
  if((await client.getBlock({blockNumber})).hash!==block.hash) throw new Error('Snapshot reorg; regenerate plan');
  plan.preflight={blockNumber:blockNumber.toString(),blockHash:block.hash,checkedAt:new Date().toISOString(),
    deployerBalance:balance.toString(),feeAuthorityCodeHash:keccak256(authorityCode),wrappedNativeCodeHash:keccak256(wrappedCode),
    fundingSufficiencyVerified:false,multisigOwnersAndThresholdVerified:false};
  // Refuse to overwrite a previously reviewed plan.
  writeFileSync(args[3],JSON.stringify(plan,null,2)+'\n',{flag:'wx'});
  console.log(`Unsigned testnet plan written to ${args[3]}. No transactions signed or broadcast.`);

}
void main().catch(() => {
  console.error('Deployment planning failed. Check public inputs, RPC configuration, network state and output path. Provider error details are withheld.');
  process.exitCode = 1;
});
