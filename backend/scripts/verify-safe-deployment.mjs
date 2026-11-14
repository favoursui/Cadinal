import { readFileSync, writeFileSync } from 'node:fs';
import { createConfiguredClient } from '../dist/apps/api/src/config/network.js';
import { loadSafeArtifacts } from './lib/safe-plan.mjs';
import { verifySafeDeployment } from './lib/verify-safe-deployment.mjs';
try {
  const args=process.argv.slice(2);
  if(args.length!==10||args[0]!=='--plan'||args[2]!=='--singleton-tx'||args[4]!=='--factory-tx'||args[6]!=='--safe-tx'||args[8]!=='--out')throw new Error();
  const plan=JSON.parse(readFileSync(args[1],'utf8'));
  const evidence=await verifySafeDeployment(createConfiguredClient(),plan,loadSafeArtifacts(),[args[3],args[5],args[7]]);
  writeFileSync(args[9],JSON.stringify(evidence,null,2)+'\n',{flag:'wx'});
  console.log(`Initial Safe state verified; evidence written to ${args[9]}. Fee authority remains unchanged.`);
} catch {
  console.error('Safe verification failed. Check the plan, three successful transaction hashes, current Safe state, RPC, confirmation depth and new output path. No registry changes made.');
  process.exitCode=1;
}
