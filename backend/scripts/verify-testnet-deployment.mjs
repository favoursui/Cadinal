import { createConfiguredClient } from '../dist/apps/api/src/config/network.js';
// Read-only verifier; never publishes or enables a registry entry.
import { readFileSync, writeFileSync } from 'node:fs';
import { QWAP } from '../dist/apps/api/src/adapters/qwap-registry.js';
import { verifyDeployment } from './lib/verify-deployment.mjs';
async function main() {
  const args=process.argv.slice(2);
  if(args.length!==8||args[0]!=='--plan'||args[2]!=='--factory-tx'||args[4]!=='--router-tx'||args[6]!=='--out')throw new Error('Usage: npm run deployment:verify -- --plan <plan.json> --factory-tx <hash> --router-tx <hash> --out <new-evidence.json>');
  const plan=JSON.parse(readFileSync(args[1],'utf8'));
  await import('./prepare-amm-artifacts.mjs');
  const artifacts=JSON.parse(readFileSync(new URL('../contracts/artifacts/upstream.json',import.meta.url),'utf8'));
  const client=createConfiguredClient();
  const result=await verifyDeployment(client,plan,artifacts,QWAP.tokens[0],[args[3],args[5]]);
  writeFileSync(args[7],JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(`Read-only verification evidence written to ${args[7]}. Registry remains unchanged.`);

}
void main().catch(() => {
  console.error('Deployment verification failed. Check public inputs, RPC configuration, network state and output path. Provider error details are withheld.');
  process.exitCode = 1;
});
