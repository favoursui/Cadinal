// Local unsigned preparation only: signing and broadcasting stay in the browser wallet.
import {buildCadinalAmm} from './build-cadinal-amm.mjs';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createConfiguredClient} from '../dist/apps/api/src/config/network.js';
import {QWAP} from '../dist/apps/api/src/adapters/qwap-registry.js';
import {loadSafeArtifacts} from './lib/safe-plan.mjs';
import {verifyControlExecution} from './lib/safe-control.mjs';
import {verifyDeployment} from './lib/verify-cadinal-amm.mjs';
import {reconstructAmmPlan,preflightAmmStep,checkAmmReceipt} from './lib/cadinal-amm-preflight.mjs';
export function createAmmServer(client,input,artifacts,wrapped,checkAuthority){
 const plan=reconstructAmmPlan(input,artifacts,wrapped),origin='http://127.0.0.1:18745';
 const planHash=createHash('sha256').update(JSON.stringify(plan)).digest('hex');
 const files=new Map([['/','index.html','text/html'],['/app.js','app.js','text/javascript'],['/style.css','style.css','text/css']].map(([url,file,type])=>[url,{type,data:readFileSync(new URL('./cadinal-amm-ui/'+file,import.meta.url))}]));let active=0;
 const server=createServer(async(req,res)=>{
 const send=(status,value,type='application/json')=>{res.writeHead(status,{'Content-Type':type+'; charset=utf-8'});res.end(type==='application/json'?JSON.stringify(value):value);};
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 if(req.headers.host!=='127.0.0.1:18745'||(req.headers.origin&&req.headers.origin!==origin)||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Local same-origin requests only.'});
 if(req.method!=='GET')return send(405,{error:'Read-only server.'});
 if(!req.url||req.url.length>1024)return send(400,{error:'Invalid request.'});
 const url=new URL(req.url,origin),file=files.get(url.pathname);
 if(file&&!url.search)return send(200,file.data,file.type);
 if(url.pathname==='/plan'&&!url.search)return send(200,{plan,planHash});
 const step=url.searchParams.get('step'),hash=url.searchParams.get('hash'),factoryHash=url.searchParams.get('factoryHash'),hashes=url.searchParams.get('hashes')?.split(',');
 const keys=url.pathname==='/preflight'?(step==='1'?['step','factoryHash']:['step']):url.pathname==='/receipt'?['step','hash']:url.pathname==='/verify'?['hashes']:undefined;
 if(!keys)return send(404,{error:'Not found.'});
 const valid=h=>typeof h==='string'&&/^0x[0-9a-fA-F]{64}$/.test(h);
 if(keys.some(k=>url.searchParams.getAll(k).length!==1)||[...url.searchParams.keys()].some(k=>!keys.includes(k))||(keys.includes('step')&&!/^[01]$/.test(step))||(keys.includes('hash')&&!valid(hash))||(keys.includes('factoryHash')&&!valid(factoryHash))||(keys.includes('hashes')&&(!hashes||hashes.length!==2||!hashes.every(valid))))return send(400,{error:'Invalid parameters.'});
 if(active>=2)return send(503,{error:'A verification is running. Try again shortly.'});active++;
 try{let result;
 if(url.pathname==='/preflight')result=await preflightAmmStep(client,plan,artifacts,wrapped,Number(step),factoryHash,checkAuthority);
 else if(url.pathname==='/receipt')result=await checkAmmReceipt(client,plan,Number(step),hash);
 else{await checkAuthority();result=await verifyDeployment(client,plan,artifacts,wrapped,hashes);}
 send(200,result);
 }catch{send(409,{error:'Deployment check failed. Check the network, nonce, balance and transaction hashes. Recover any submitted transaction before retrying.'});}finally{active--;}
 });server.requestTimeout=15000;server.headersTimeout=10000;return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{
 const args=process.argv.slice(2);if(args.length!==6||args[0]!=='--plan'||args[2]!=='--safe-plan'||args[4]!=='--control-evidence')throw Error();
 const read=p=>JSON.parse(readFileSync(p,'utf8')),plan=read(args[1]),safePlan=read(args[3]),control=read(args[5]),client=createConfiguredClient();
 if(control.status!=='safe-control-checks-passed'||plan.feeAuthority.toLowerCase()!==safePlan.predictedAddresses.safe.toLowerCase()||control.safeAddress.toLowerCase()!==plan.feeAuthority.toLowerCase())throw Error();
 const safeArtifacts=loadSafeArtifacts();
 const checkAuthority=async()=>{const result=await verifyControlExecution(client,safePlan,safeArtifacts,control.deploymentVerification,control.transactionHash);if(result.state!=='confirmed')throw Error('Authority control test unconfirmed');};
 const server=createAmmServer(client,plan,Object.fromEntries(Object.entries(await buildCadinalAmm()).map(([name,a])=>[name,a.bytecode])),QWAP.tokens[0],checkAuthority);
 server.on('error',()=>{console.error('Cannot start AMM page. Check port 18745.');process.exitCode=1;});
 server.listen(18745,'127.0.0.1',()=>console.log('Open http://127.0.0.1:18745. No transactions are sent automatically.'));
 process.once('SIGINT',()=>server.close());process.once('SIGTERM',()=>server.close());
}catch{console.error('Usage: amm:serve -- --plan <amm-plan> --safe-plan <safe-plan> --control-evidence <control-json>');process.exitCode=1;}}
