import {readFileSync,writeFileSync,mkdirSync,existsSync,chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,resolve,posix} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {keccak256} from 'viem';
const root=fileURLToPath(new URL('../',import.meta.url)),out=resolve(root,'contracts/artifacts/cadinal-router');
const compilerName='solc-linux-amd64-v0.6.6+commit.6c089d02',compilerSha='5d8cd4e0cc02e9946497db68c06d56326a78ff95a21c9265cfedb819a10a539d';
const upstreamHash='0x60ed3c9563fab19baceb6555668bf136db1f18d96b3b177f3726fccdb254f94b';
export function withoutMetadata(hex){const n=parseInt(hex.slice(-4),16);if(!Number.isFinite(n)||n<1||(n+2)*2>=hex.length)throw Error('Invalid metadata trailer');return hex.slice(0,-(n+2)*2);}
export async function buildCadinalRouter(){
 mkdirSync(out,{recursive:true});const pkg=resolve(root,'node_modules/@uniswap/v2-periphery'),require=createRequire(pkg+'/package.json');
 const meta=JSON.parse(readFileSync(pkg+'/package.json'));if(meta.version!=='1.1.0-beta.0'||meta.license!=='GPL-3.0-or-later')throw Error('Unreviewed upstream package');
 const original={},renamed={};
 function add(key){if(original[key])return;let path;
 if(key.startsWith('@')){const parts=key.split('/');path=resolve(dirname(require.resolve(parts.slice(0,2).join('/')+'/package.json')),parts.slice(2).join('/'));}else path=resolve(pkg,key);
 const content=readFileSync(path,'utf8');original[key]={content};
 const ownKey=key==='contracts/UniswapV2Router02.sol'?'contracts/CadinalRouter.sol':key;
 const own=readFileSync(resolve(root,'contracts/cadinal-router',ownKey),'utf8');
 const expected=key==='contracts/UniswapV2Router02.sol'?content.replace('contract UniswapV2Router02 is','contract CadinalRouter is'):content;
 if(own!==expected)throw Error('Unexpected source modification: '+ownKey);renamed[ownKey]={content:own};
 for(const m of content.matchAll(/import\s+(?:[^'";]*from\s*)?['"]([^'"]+)['"]\s*;/g)){const dep=m[1];add(dep.startsWith('.')?posix.normalize(posix.join(posix.dirname(key),dep)):dep);}
 }
 add('contracts/UniswapV2Router02.sol');
 const settings={optimizer:{enabled:true,runs:999999},evmVersion:'istanbul',libraries:{},remappings:[],outputSelection:{'*':{'*':['abi','evm.bytecode.object','evm.deployedBytecode.object','metadata']}}};
 const input=sources=>({language:'Solidity',sources,settings});const compiler=resolve(out,compilerName),cached=resolve(root,'contracts/artifacts/source-verification',compilerName);
 if(!existsSync(compiler)){
 let bytes;if(existsSync(cached))bytes=readFileSync(cached);else{const response=await fetch('https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/'+compilerName,{signal:AbortSignal.timeout(120000)});if(!response.ok)throw Error('Compiler download failed');bytes=Buffer.from(await response.arrayBuffer());}
 if(createHash('sha256').update(bytes).digest('hex')!==compilerSha)throw Error('Compiler integrity mismatch');writeFileSync(compiler,bytes,{flag:'wx',mode:0o700});
 }
 if(createHash('sha256').update(readFileSync(compiler)).digest('hex')!==compilerSha)throw Error('Compiler integrity mismatch');chmodSync(compiler,0o700);
 function compile(sources,file,name){const result=spawnSync(compiler,['--standard-json'],{input:JSON.stringify(input(sources)),encoding:'utf8',maxBuffer:32*1024*1024,timeout:120000});if(result.status!==0)throw Error('Compile failed');const output=JSON.parse(result.stdout);if(output.errors?.some(e=>e.severity==='error'))throw Error('Solidity compile error');return output.contracts[file][name];}
 const old=compile(original,'contracts/UniswapV2Router02.sol','UniswapV2Router02'),own=compile(renamed,'contracts/CadinalRouter.sol','CadinalRouter');
 if(keccak256('0x'+old.evm.bytecode.object)!==upstreamHash)throw Error('Upstream reproduction mismatch');
 for(const kind of ['bytecode','deployedBytecode'])if(withoutMetadata(old.evm[kind].object)!==withoutMetadata(own.evm[kind].object))throw Error('Executable bytecode changed');
 if(JSON.stringify(old.abi)!==JSON.stringify(own.abi))throw Error('ABI changed');
 const artifact={contractName:'CadinalRouter',compiler:'v0.6.6+commit.6c089d02',compilerSha256:'0x'+compilerSha,abi:own.abi,bytecode:'0x'+own.evm.bytecode.object,creationCodeHash:keccak256('0x'+own.evm.bytecode.object),upstreamCreationCodeHash:upstreamHash,executableBytecodeMatchesUpstream:true,sourceHashes:Object.fromEntries(Object.entries(renamed).map(([path,s])=>[path,keccak256('0x'+Buffer.from(s.content).toString('hex'))]))};
 writeFileSync(resolve(out,'CadinalRouter.standard-input.json'),JSON.stringify(input(renamed),null,2)+'\n');writeFileSync(resolve(out,'CadinalRouter.json'),JSON.stringify(artifact,null,2)+'\n');return artifact;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{const result=await buildCadinalRouter();console.log(JSON.stringify({contract:result.contractName,creationCodeHash:result.creationCodeHash,executableBytecodeMatchesUpstream:true}));}catch(e){console.error(e.message);process.exitCode=1;}}
