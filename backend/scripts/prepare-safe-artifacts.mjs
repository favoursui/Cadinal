// Downloads a pinned archive only. No package installation or lifecycle scripts.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SAFE_PACKAGE, verifySafeArtifacts } from './lib/safe-plan.mjs';
const directory = new URL('../contracts/artifacts/', import.meta.url);
const archive = new URL('safe-contracts-1.4.1-2.tgz', directory);
try {
  mkdirSync(directory,{recursive:true});
  if (!existsSync(archive)) {
    const response = await fetch(SAFE_PACKAGE.url,{redirect:'error',signal:AbortSignal.timeout(30000)});
    if (!response.ok || !response.body) throw new Error();
    const parts=[]; let size=0;
    for await (const chunk of response.body) {size+=chunk.length;if(size>2000000)throw new Error();parts.push(chunk);}
    const bytes=Buffer.concat(parts);
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}`!==SAFE_PACKAGE.integrity)throw new Error();
    writeFileSync(archive,bytes,{flag:'wx'});
  }
  if (`sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`!==SAFE_PACKAGE.integrity)throw new Error();
  const extract = path => execFileSync('tar',['-xOf',fileURLToPath(archive),`package/${path}`],{encoding:'utf8',maxBuffer:2000000});
  const metadata=JSON.parse(extract('package.json'));
  if(metadata.name!==SAFE_PACKAGE.name||metadata.version!==SAFE_PACKAGE.version||metadata.license!=='LGPL-3.0')throw new Error();
  const artifacts={package:SAFE_PACKAGE,license:extract('LICENSE')};
  for (const [name,path] of Object.entries({SafeL2:'SafeL2.sol/SafeL2.json',SafeProxyFactory:'proxies/SafeProxyFactory.sol/SafeProxyFactory.json',SafeProxy:'proxies/SafeProxy.sol/SafeProxy.json'})) {
    artifacts[name]=JSON.parse(extract(`build/artifacts/contracts/${path}`));
  }
  verifySafeArtifacts(artifacts);
  const temporary=new URL(`safe-${randomUUID()}.tmp`,directory);
  try {writeFileSync(temporary,JSON.stringify(artifacts,null,2)+'\n',{flag:'wx'});renameSync(temporary,new URL('safe-1.4.1.json',directory));}
  finally {rmSync(temporary,{force:true});}
  console.log('Pinned Safe 1.4.1 artifacts verified. No packages installed or contracts deployed.');
} catch {
  console.error('Safe artifact preparation failed. Check network, tar availability, output permissions, and pinned archive integrity.');
  process.exitCode=1;
}
