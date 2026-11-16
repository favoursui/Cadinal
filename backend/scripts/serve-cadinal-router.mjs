import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {buildCadinalRouter} from './build-cadinal-router.mjs';
import {namedRouterPlan,reconstructNamedPlan,preflightNamedRouter,verifyNamedRouter} from './lib/named-router.mjs';
import {createConfiguredClient} from '../dist/apps/api/src/config/network.js';
import {CADINAL_VENUE} from '../dist/apps/api/src/adapters/cadinal-registry.js';
export function namedRouterConfig(){const v=CADINAL_VENUE;return {deployer:'0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51',factory:v.factory,wrapped:v.tokens[0].address,token:v.tokens[1].address,authority:'0xc62CB5254AD70faE291ad5Fc796065E8cFe69aAa',pool:'0x264ee763906d572eb48f3E30850BBf6b4540558d',identities:[{address:v.factory,codeHash:v.factoryHash},v.tokens[0],v.tokens[1]]};}
export function createNamedRouterServer(client,c,artifact,input){
 const plan=reconstructNamedPlan(c,artifact,input),planHash=createHash('sha256').update(JSON.stringify(plan)).digest('hex');let active=0;
 const files=new Map([['/','index.html','text/html'],['/app.js','app.js','text/javascript'],['/style.css','style.css','text/css']].map(([url,file,type])=>[url,{type,data:readFileSync(new URL('./cadinal-router-ui/'+file,import.meta.url))}]));
 const server=createServer(async(req,res)=>{
 const send=(status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type+'; charset=utf-8'});res.end(type==='application/json'?JSON.stringify(data):data);};
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 if(req.headers.host!=='127.0.0.1:18744'||req.headers.origin&&req.headers.origin!=='http://127.0.0.1:18744'||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Local same-origin requests only'});
 if(req.method!=='GET')return send(405,{error:'Read-only server'});if(!req.url||req.url.length>1024)return send(400,{error:'Invalid request'});
 const url=new URL(req.url,'http://127.0.0.1:18744'),file=files.get(url.pathname);if(file&&!url.search)return send(200,file.data,file.type);if(url.pathname==='/plan'&&!url.search)return send(200,{plan,planHash});
 const keys=url.pathname==='/preflight'?['step']:url.pathname==='/receipt'?['step','hash']:url.pathname==='/verify'?['hashes']:undefined;
 if(!keys)return send(404,{error:'Not found'});const hash=url.searchParams.get(url.pathname==='/verify'?'hashes':'hash');
 if(keys.some(k=>url.searchParams.getAll(k).length!==1)||[...url.searchParams.keys()].some(k=>!keys.includes(k))||keys.includes('step')&&url.searchParams.get('step')!=='0'||url.pathname!=='/preflight'&&!/^0x[0-9a-fA-F]{64}$/.test(hash||''))return send(400,{error:'Invalid parameters'});
 if(active>=2)return send(503,{error:'A check is running. Try again shortly.'});active++;
 try{const result=url.pathname==='/preflight'?await preflightNamedRouter(client,c,artifact,plan):await verifyNamedRouter(client,c,artifact,plan,hash);if(url.pathname==='/verify'&&result.state!=='confirmed')return send(409,{error:'Deployment not confirmed'});send(200,result);}catch{send(409,{error:'Router check failed. Check network, nonce, gas balance and the transaction hash. Recover an existing transaction before retrying.'});}finally{active--;}
 });server.requestTimeout=15000;server.headersTimeout=10000;return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{
 const args=process.argv.slice(2);if(args.length!==2||!['--prepare','--plan'].includes(args[0]))throw Error('Invalid arguments');
 const artifact=await buildCadinalRouter(),c=namedRouterConfig(),client=createConfiguredClient();let plan;
 if(args[0]==='--prepare'){plan=namedRouterPlan(c,artifact,String(await client.getTransactionCount({address:c.deployer,blockTag:'pending'})));await preflightNamedRouter(client,c,artifact,plan);writeFileSync(args[1],JSON.stringify(plan,null,2)+'\n',{flag:'wx'});console.log('Unsigned CadinalRouter plan written. Nothing deployed.');}
 else{plan=JSON.parse(readFileSync(args[1],'utf8'));const server=createNamedRouterServer(client,c,artifact,plan);server.on('error',()=>{console.error('Cannot start local page on port 18744');process.exitCode=1;});server.listen(18744,'127.0.0.1',()=>console.log('Open http://127.0.0.1:18744. Wallet approval required; no automatic transactions.'));process.once('SIGINT',()=>server.close());process.once('SIGTERM',()=>server.close());}
}catch{console.error('Router preparation failed. Use --prepare <new-plan.json> or --plan <existing-plan.json>. Check artifacts, nonce, network and gas balance. No plan is overwritten.');process.exitCode=1;}}
