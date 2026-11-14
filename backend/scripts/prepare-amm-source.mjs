import {readFileSync,writeFileSync,mkdirSync,existsSync,chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,resolve,posix} from 'node:path';
import {spawnSync} from 'node:child_process';
import {keccak256,encodeAbiParameters} from 'viem';
import {buildDeploymentPlan} from './lib/deployment-plan.mjs';
const root=new URL('../',import.meta.url),out=new URL('../contracts/artifacts/source-verification/',import.meta.url);
mkdirSync(out,{recursive:true});
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const args=process.argv.slice(2);if(args.length!==2||args[0]!=='--plan')throw Error('Use --plan <amm-plan>');
const plan=read(args[1]),artifacts=read(new URL('../contracts/artifacts/upstream.json',import.meta.url));
const expected=buildDeploymentPlan({chainId:plan.chainId,deployer:plan.deployer,feeAuthority:plan.feeAuthority,nonce:plan.transactions[0].transaction.nonce},artifacts,plan.wrappedNative);
if(JSON.stringify(expected.transactions)!==JSON.stringify(plan.transactions))throw Error('Plan mismatch');
const list=await(await fetch('https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/list.json',{signal:AbortSignal.timeout(60000)})).json();
const manifest={chainId:19480,sourceVerificationComplete:false,contracts:[]};
for(const [pkg,name,version,step] of [['v2-core','UniswapV2Factory','0.5.16',0],['v2-periphery','UniswapV2Router02','0.6.6',1]]){
 const packageDir=resolve(new URL(root).pathname,'node_modules/@uniswap/'+pkg),require=createRequire(packageDir+'/package.json');
 const artifact=read(packageDir+'/build/'+name+'.json');
 const sources={};
 function add(key){if(sources[key])return;let file;
 if(key.startsWith('@')){const parts=key.split('/'),packageName=parts.slice(0,2).join('/');file=resolve(dirname(require.resolve(packageName+'/package.json')),parts.slice(2).join('/'));}
 else file=resolve(packageDir,key);
 const content=readFileSync(file,'utf8');sources[key]={content};
 const regex=/import\s+(?:[^'";]*from\s*)?['"]([^'"]+)['"]\s*;/g;for(const match of content.matchAll(regex)){const dep=match[1];add(dep.startsWith('.')?posix.normalize(posix.join(posix.dirname(key),dep)):dep);}
 }
 const target='contracts/'+name+'.sol';add(target);
 let settings={optimizer:{enabled:true,runs:999999},evmVersion:'istanbul',libraries:{},remappings:[]};
 if(artifact.metadata){const meta=JSON.parse(artifact.metadata);for(const [key,value] of Object.entries(meta.sources)){if(!sources[key]||keccak256('0x'+Buffer.from(sources[key].content).toString('hex'))!==value.keccak256)throw Error('Source hash mismatch '+key);}const {compilationTarget,...rest}=meta.settings;settings=rest;}
 const input={language:'Solidity',sources,settings:{...settings,outputSelection:{'*':{'*':['abi','evm.bytecode.object','evm.deployedBytecode.object','metadata']}}}};
 const build=list.builds.find(b=>b.path===list.releases[version]);if(!build||build.version!==version)throw Error('Missing compiler');
 const compiler=new URL(build.path,out);
 if(!existsSync(compiler)){const response=await fetch('https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/'+build.path,{signal:AbortSignal.timeout(120000)});if(!response.ok)throw Error('Compiler download failed');writeFileSync(compiler,Buffer.from(await response.arrayBuffer()),{flag:'wx'});}
 const bytes=readFileSync(compiler);if('0x'+createHash('sha256').update(bytes).digest('hex')!==build.sha256||keccak256(bytes)!==build.keccak256)throw Error('Compiler integrity mismatch');chmodSync(compiler,0o700);
 const result=spawnSync(compiler.pathname,['--standard-json'],{input:JSON.stringify(input),encoding:'utf8',timeout:120000,maxBuffer:32*1024*1024});if(result.status!==0)throw Error('Compiler failed');
 const compiled=JSON.parse(result.stdout);if(compiled.errors?.some(e=>e.severity==='error'))throw Error(JSON.stringify(compiled.errors));
 const contract=compiled.contracts[target][name],code='0x'+contract.evm.bytecode.object;
 if(keccak256(code)!==plan.creationCodeHashes[name])throw Error('Recompiled creation code differs: '+name+' '+keccak256(code));
 writeFileSync(new URL(name+'.standard-input.json',out),JSON.stringify(input,null,2)+'\n');
 const constructorArguments=step===0?encodeAbiParameters([{type:'address'}],[plan.feeAuthority]):encodeAbiParameters([{type:'address'},{type:'address'}],[plan.predictedAddresses.factory,plan.wrappedNative]);
 writeFileSync(new URL(name+'.constructor-arguments.txt',out),constructorArguments.slice(2)+'\n');
 writeFileSync(new URL(name+'.LICENSE',out),readFileSync(packageDir+'/LICENSE'));
 manifest.contracts.push({name,address:plan.transactions[step].predictedAddress,compiler:build.longVersion,compilerSha256:build.sha256,contract:target+':'+name,optimizer:settings.optimizer,evmVersion:settings.evmVersion,creationCodeHash:keccak256(code),reproduced:true,inputFile:name+'.standard-input.json',constructorArgumentsFile:name+'.constructor-arguments.txt'});
 console.log(name+': exact creation bytecode reproduced.');
}
writeFileSync(new URL('manifest.json',out),JSON.stringify(manifest,null,2)+'\n');
console.log('Explorer inputs prepared in contracts/artifacts/source-verification/. No explorer submission or on-chain transaction performed.');
