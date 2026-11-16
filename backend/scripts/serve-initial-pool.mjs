import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {encodeFunctionData,keccak256} from 'viem';
import {createConfiguredClient} from '../dist/apps/api/src/config/network.js';
import {CADINAL_VENUE} from '../dist/apps/api/src/adapters/cadinal-registry.js';
import {seedAbi,seedStatus,prepareSeed,verifySeedReceipt} from './lib/initial-pool.mjs';
export function publicSeedConfig(){
 const v={...CADINAL_VENUE,router:'0x7f627910EcD3e89aAb79519C90Cb6CAa96e327c1',routerHash:'0xfe6b4e4f084ddbdc5b18047c0fb309bfbedb9940fd9de5b46fedcf99ff444899'},wrapped=v.tokens[0],token=v.tokens.find(t=>t.symbol==='USDC');
 const artifact=JSON.parse(readFileSync(new URL('../node_modules/@uniswap/v2-core/build/UniswapV2Pair.json',import.meta.url)));
 if(keccak256(artifact.bytecode.startsWith('0x')?artifact.bytecode:'0x'+artifact.bytecode)!=='0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f')throw Error('Pair artifact mismatch');
 return {wallet:'0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51',router:v.router,factory:v.factory,wrapped:wrapped.address,token:token.address,authority:'0xc62CB5254AD70faE291ad5Fc796065E8cFe69aAa',nativeAmount:20000000000000000000n,tokenAmount:10000000n,pairHash:keccak256('0x'+artifact.evm.deployedBytecode.object),identities:[{address:v.router,codeHash:v.routerHash},{address:v.factory,codeHash:v.factoryHash},wrapped,token]};
}
export function createSeedServer(client,c){
 const publicConfig={wallet:c.wallet,router:c.router,token:c.token,nativeAmount:c.nativeAmount.toString(),tokenAmount:c.tokenAmount.toString(),approvalData:encodeFunctionData({abi:seedAbi,functionName:'approve',args:[c.router,c.tokenAmount]})};publicConfig.key=createHash('sha256').update(JSON.stringify(publicConfig)).digest('hex');
 const files=new Map([['/','index.html','text/html'],['/app.js','app.js','text/javascript'],['/style.css','style.css','text/css']].map(([url,file,type])=>[url,{type,data:readFileSync(new URL('./initial-pool-ui/'+file,import.meta.url))}]));let active=0;
 const server=createServer(async(req,res)=>{
 const send=(status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type+'; charset=utf-8'});res.end(type==='application/json'?JSON.stringify(data):data);};
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 if(req.headers.host!=='127.0.0.1:18743'||req.headers.origin&&req.headers.origin!=='http://127.0.0.1:18743'||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Local same-origin requests only'});
 if(req.method!=='GET')return send(405,{error:'Read-only server'});if(!req.url||req.url.length>1024)return send(400,{error:'Invalid request'});
 const url=new URL(req.url,'http://127.0.0.1:18743'),file=files.get(url.pathname);if(file&&!url.search)return send(200,file.data,file.type);if(url.pathname==='/config'&&!url.search)return send(200,publicConfig);
 const keys=url.pathname==='/status'?[]:url.pathname==='/prepare'?['kind']:url.pathname==='/receipt'?['kind','hash']:undefined;if(!keys)return send(404,{error:'Not found'});
 const kind=url.searchParams.get('kind'),hash=url.searchParams.get('hash');if(keys.some(k=>url.searchParams.getAll(k).length!==1)||[...url.searchParams.keys()].some(k=>!keys.includes(k))||keys.includes('kind')&&!['approval','deposit'].includes(kind)||keys.includes('hash')&&!/^0x[0-9a-fA-F]{64}$/.test(hash||''))return send(400,{error:'Invalid parameters'});
 if(active>=2)return send(503,{error:'A check is running. Try again shortly.'});active++;
 try{const result=url.pathname==='/status'?await seedStatus(client,c):url.pathname==='/prepare'?await prepareSeed(client,c,kind):await verifySeedReceipt(client,c,kind,hash);send(200,result);}catch{send(409,{error:'Pool check failed. Check balances, allowance, network and transaction history. A pool that already exists cannot be initialized again.'});}finally{active--;}
 });server.requestTimeout=15000;server.headersTimeout=10000;return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{if(process.argv.length!==2)throw Error('No overrides supported');const server=createSeedServer(createConfiguredClient(),publicSeedConfig());server.on('error',()=>{console.error('Cannot start local pool tool on port 18743');process.exitCode=1;});server.listen(18743,'127.0.0.1',()=>console.log('Open http://127.0.0.1:18743. No transactions sent automatically.'));process.once('SIGINT',()=>server.close());process.once('SIGTERM',()=>server.close());}catch{console.error('Could not load the fixed Cadinal initial pool configuration.');process.exitCode=1;}}
