// Reproduce pinned upstream artifacts, then compile the explicitly reviewed branding changes.
import {readFileSync,writeFileSync,mkdirSync,existsSync,chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname,resolve,posix} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {keccak256} from 'viem';
const root=fileURLToPath(new URL('../',import.meta.url));
const out=resolve(root,'contracts/artifacts/cadinal-amm');
const pairHash='96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f';
const specs=[
 {kind:'core',pkg:'@uniswap/v2-core',version:'1.0.1',file:'contracts/UniswapV2Factory.sol',name:'UniswapV2Factory',hash:'0x8716c49c3c982e1d8b8beaab0a95d88cc5ec06681dded0f951fa1f3059c1e32a',compiler:'0.5.16+commit.9c3226ce',sha:'a15f01700ec7e02f91bbdfd4b6ff4450b3c2decae173e4f41910a3cfbaf5d3d3'},
 {kind:'periphery',pkg:'@uniswap/v2-periphery',version:'1.1.0-beta.0',file:'contracts/UniswapV2Router02.sol',name:'UniswapV2Router02',hash:'0x60ed3c9563fab19baceb6555668bf136db1f18d96b3b177f3726fccdb254f94b',compiler:'0.6.6+commit.6c089d02',sha:'5d8cd4e0cc02e9946497db68c06d56326a78ff95a21c9265cfedb819a10a539d'},
];
export const brand=s=>s.replaceAll('UniswapV2Router02','CadinalRouter').replaceAll('UniswapV2','Cadinal').replaceAll('Uniswap V2','Cadinal LP').replaceAll('UNI-V2','CDNL-LP');
function sources(spec){
 const pkg=resolve(root,'node_modules',spec.pkg),req=createRequire(pkg+'/package.json'),meta=JSON.parse(readFileSync(pkg+'/package.json'));
 if(meta.version!==spec.version||meta.license!=='GPL-3.0-or-later')throw Error('Upstream version/license mismatch');
 const result={};function add(key){if(result[key])return;const parts=key.split('/');const path=key.startsWith('@')?resolve(dirname(req.resolve(parts.slice(0,2).join('/')+'/package.json')),parts.slice(2).join('/')):resolve(pkg,key);const content=readFileSync(path,'utf8');result[key]={content};for(const m of content.matchAll(/import\s+(?:[^'";]*from\s*)?['"]([^'"]+)['"]\s*;/g))add(m[1].startsWith('.')?posix.normalize(posix.join(posix.dirname(key),m[1])):m[1]);}add(spec.file);return result;
}
const settings={optimizer:{enabled:true,runs:999999},evmVersion:'istanbul',libraries:{},remappings:[],outputSelection:{'*':{'*':['abi','evm.bytecode.object','evm.deployedBytecode.object','metadata']}}};
export async function buildCadinalAmm({initialize=false}={}){
 mkdirSync(out,{recursive:true});const artifacts={};let newPairHash;
 for(const spec of specs){
  const original=sources(spec),own={};
  for(const [key,{content}] of Object.entries(original)){
   const dest=brand(key),expected=brand(content).replaceAll(pairHash,'__CADINAL_PAIR_HASH__'),file=resolve(root,'contracts/cadinal-amm',spec.kind,dest);
   if(initialize){mkdirSync(dirname(file),{recursive:true});writeFileSync(file,expected,{flag:'wx'});}
   const actual=readFileSync(file,'utf8');if(actual!==expected)throw Error('Unexpected source change: '+dest);
   own[dest]={content:actual.replaceAll('__CADINAL_PAIR_HASH__',newPairHash||'')};
  }
  const filename='solc-linux-amd64-v'+spec.compiler,compiler=resolve(out,filename),cache=resolve(root,'contracts/artifacts/source-verification',filename);
  if(!existsSync(compiler)){let bytes;if(existsSync(cache))bytes=readFileSync(cache);else{const r=await fetch('https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/linux-amd64/'+filename,{signal:AbortSignal.timeout(120000)});if(!r.ok)throw Error('Compiler download failed');bytes=Buffer.from(await r.arrayBuffer());}if(createHash('sha256').update(bytes).digest('hex')!==spec.sha)throw Error('Compiler integrity mismatch');writeFileSync(compiler,bytes,{flag:'wx',mode:0o700});}
  if(createHash('sha256').update(readFileSync(compiler)).digest('hex')!==spec.sha)throw Error('Compiler integrity mismatch');chmodSync(compiler,0o700);
  const input=sources=>({language:'Solidity',sources,settings});
  function compile(s){const r=spawnSync(compiler,['--standard-json'],{input:JSON.stringify(input(s)),encoding:'utf8',maxBuffer:40*1024*1024,timeout:120000});if(r.status!==0)throw Error('Compiler failed');const result=JSON.parse(r.stdout);const errors=result.errors?.filter(e=>e.severity==='error');if(errors?.length)throw Error(errors.map(e=>e.formattedMessage).join('\n'));return result.contracts;}
  const old=compile(original);if(keccak256('0x'+old[spec.file][spec.name].evm.bytecode.object)!==spec.hash)throw Error('Upstream reproduction mismatch');
  if(spec.kind==='core'&&keccak256('0x'+old['contracts/UniswapV2Pair.sol'].UniswapV2Pair.evm.bytecode.object)!=='0x'+pairHash)throw Error('Upstream pair mismatch');
  const compiled=compile(own);
  for(const name of spec.kind==='core'?['CadinalFactory','CadinalPair','CadinalERC20']:['CadinalRouter']){
   const c=compiled['contracts/'+name+'.sol'][name];const a={contractName:name,compiler:'v'+spec.compiler,compilerSha256:spec.sha,abi:c.abi,bytecode:'0x'+c.evm.bytecode.object,runtimeBytecode:'0x'+c.evm.deployedBytecode.object,creationCodeHash:keccak256('0x'+c.evm.bytecode.object),sourceHashes:Object.fromEntries(Object.entries(own).map(([k,v])=>[k,keccak256('0x'+Buffer.from(v.content).toString('hex'))]))};
   artifacts[name]=a;writeFileSync(resolve(out,name+'.json'),JSON.stringify(a,null,2)+'\n');writeFileSync(resolve(out,name+'.standard-input.json'),JSON.stringify(input(own),null,2)+'\n');
  }
  if(spec.kind==='core')newPairHash=artifacts.CadinalPair.creationCodeHash.slice(2);
 }
 if(!artifacts.CadinalRouter.bytecode.includes(newPairHash))throw Error('Router missing Cadinal pair init-code hash');
 writeFileSync(resolve(out,'manifest.json'),JSON.stringify({status:'built-not-deployed',lpName:'Cadinal LP',lpSymbol:'CDNL-LP',pairInitCodeHash:'0x'+newPairHash,creationCodeHashes:Object.fromEntries(Object.entries(artifacts).map(([k,v])=>[k,v.creationCodeHash])),mainnetApproved:false},null,2)+'\n');return artifacts;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{const a=await buildCadinalAmm({initialize:process.argv.includes('--initialize')});console.log(JSON.stringify(Object.fromEntries(Object.entries(a).map(([k,v])=>[k,v.creationCodeHash])),null,2));}catch(e){console.error(e.message);process.exitCode=1;}}
