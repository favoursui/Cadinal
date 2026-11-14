// Read-only QMS preflight; never obtains a signer or broadcasts.
import { readFileSync, writeFileSync } from 'node:fs';
import { createConfiguredClient } from '../dist/apps/api/src/config/network.js';
import { buildSafePlan, loadSafeArtifacts, validateSafeOwners } from './lib/safe-plan.mjs';
import { preflightSafeStep } from './lib/safe-preflight.mjs';
try {
  const args=process.argv.slice(2);
  if(args.length!==4||args[0]!=='--config'||args[2]!=='--out')throw new Error('Usage: npm run safe:plan -- --config <owners.json> --out <new-plan.json>');
  const config=validateSafeOwners(JSON.parse(readFileSync(args[1],'utf8')));
  const artifacts=loadSafeArtifacts(),client=createConfiguredClient();
  if(await client.getChainId()!==19480)throw new Error('RPC chain mismatch');
  const nonce=String(await client.getTransactionCount({address:config.deployer,blockTag:'pending'}));
  const plan=buildSafePlan({...config,nonce,saltNonce:'0'},artifacts);
  const preflight=await preflightSafeStep(client,plan,artifacts,0);
  plan.preflight={...preflight.snapshot,checkedAt:new Date().toISOString(),firstStepMaximumGasCostQms:preflight.maximumGasCostQms,allStepsFundingVerified:false,proxySimulationComplete:false};
  writeFileSync(args[3],JSON.stringify(plan,null,2)+'\n',{flag:'wx'});
  console.log(`Unsigned 2-of-3 Safe plan written to ${args[3]}. Predicted Safe: ${plan.predictedAddresses.safe}. This address is not deployed or usable yet.`);
} catch {
  console.error('Safe planning failed. Check owner configuration, prepared artifacts, RPC chain/state, deployer funding/nonce and new output path. No transaction was signed or broadcast.');
  process.exitCode=1;
}
