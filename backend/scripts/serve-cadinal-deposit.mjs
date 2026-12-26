import {createServer} from 'node:http';
import {readFileSync,writeFileSync,mkdirSync,readdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createConfiguredClient} from '../dist/apps/api/src/config/network.js';
import {depositConfig,previewDeposit,prepareDeposit,verifyDeposit} from './lib/cadinal-deposit.mjs';
export function createDepositServer(client,c,storage=fileURLToPath(new URL('../contracts/artifacts/deposit-tickets/testnet2/',import.meta.url))){
 mkdirSync(storage,{recursive:true});const origin='http://127.0.0.1:18746';let active=0;
 const files=new Map([['/','index.html','text/html'],['/app.js','app.js','text/javascript'],['/style.css','style.css','text/css']].map(([url,name,type])=>[url,{type,data:readFileSync(new URL('./cadinal-deposit-ui/'+name,import.meta.url))}]));
 const server=createServer(async(req,res)=>{const send=(status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type+'; charset=utf-8'});res.end(type==='application/json'?JSON.stringify(data):data);};
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  if(req.headers.host!=='127.0.0.1:18746'||req.headers.origin&&req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Local same-origin requests only'});
  if(req.method!=='GET')return send(405,{error:'Wallet preparation only'});if(!req.url||req.url.length>1500)return send(400,{error:'Invalid request'});
  const u=new URL(req.url,origin),f=files.get(u.pathname);if(f&&!u.search)return send(200,f.data,f.type);if(u.pathname==='/config'&&!u.search)return send(200,{chainId:c.chainId,wallet:c.wallet,router:c.router,factory:c.factory,tokens:c.tokens});
  const fields=['tokenA','tokenB','amountA','amountB'],keys=u.pathname==='/preview'?fields:u.pathname==='/prepare'?[...fields,'kind']:u.pathname==='/ticket'?['id']:u.pathname==='/receipt'?['id','hash']:null;if(!keys)return send(404,{error:'Not found'});
  if(keys.some(k=>u.searchParams.getAll(k).length!==1)||[...u.searchParams.keys()].some(k=>!keys.includes(k)))return send(400,{error:'Invalid parameters'});const id=u.searchParams.get('id');if(id&&!/^[0-9a-f-]{36}$/.test(id))return send(400,{error:'Invalid ticket'});
  if(active>=2)return send(503,{error:'A check is running; try again shortly'});active++;
  try{const input=Object.fromEntries(fields.map(k=>[k,u.searchParams.get(k)]));let result;
   if(u.pathname==='/preview')result=await previewDeposit(client,c,input);
   else if(u.pathname==='/prepare'){if(readdirSync(storage).length>=500)throw Error();result=await prepareDeposit(client,c,input,u.searchParams.get('kind'));result.id=randomUUID();writeFileSync(storage+'/'+result.id+'.json',JSON.stringify(result),{flag:'wx',mode:0o600});}
   else {const ticket=JSON.parse(readFileSync(storage+'/'+id+'.json'));result=u.pathname==='/ticket'?ticket:await verifyDeposit(client,c,ticket,u.searchParams.get('hash'));}
   send(200,result);
  }catch{send(409,{error:'Check the selected assets, balances and approvals, then refresh the preview. Recover any submitted transaction before retrying.'});}finally{active--;}
 });server.requestTimeout=15000;server.headersTimeout=10000;return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{if(process.argv.length!==2)throw Error();const s=createDepositServer(createConfiguredClient(),depositConfig());s.on('error',()=>{console.error('Could not start the deposit page on port 18746');process.exitCode=1;});s.listen(18746,'127.0.0.1',()=>console.log('Open http://127.0.0.1:18746 — Cadinal liquidity deposit'));for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>s.close());}catch{console.error('Build and verify the Cadinal contracts before starting the deposit page');process.exitCode=1;}}
