// Local browser signing only. The server cannot sign or broadcast transactions.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { TransactionReceiptNotFoundError, TransactionNotFoundError } from 'viem';
import { createConfiguredClient } from '../dist/apps/api/src/config/network.js';
import { loadSafeArtifacts } from './lib/safe-plan.mjs';
import { preflightSafeStep, reconstructSafePlan } from './lib/safe-preflight.mjs';
import { verifySafeDeployment } from './lib/verify-safe-deployment.mjs';
import {controlDeploymentHashes,prepareControlProposal,validateControlSignature,prepareControlExecution,verifyControlExecution} from './lib/safe-control.mjs';
const origin='http://127.0.0.1:18741';
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const hashValid=hash=>typeof hash==='string'&&/^0x[0-9a-fA-F]{64}$/.test(hash);
const ensure=value=>{if(!value)throw new Error('Deployment does not match plan');};
export async function checkSafeReceipt(client,plan,index,hash) {
  ensure(Number.isInteger(index)&&index>=0&&index<3&&hashValid(hash));
  ensure(await client.getChainId()===19480);
  let tx,receipt;
  try {[tx,receipt]=await Promise.all([client.getTransaction({hash}),client.getTransactionReceipt({hash})]);}
  catch(error){if(error instanceof TransactionReceiptNotFoundError||error instanceof TransactionNotFoundError)return {state:'pending'};throw error;}
  const expected=plan.transactions[index],wanted=expected.transaction;
  ensure(same(tx.hash,hash)&&same(receipt.transactionHash,hash)&&same(tx.from,plan.deployer)&&same(receipt.from,plan.deployer)&&BigInt(tx.nonce)===BigInt(wanted.nonce)&&same(tx.input,wanted.data)&&tx.value===0n);
  ensure(wanted.to?same(tx.to,wanted.to)&&same(receipt.to,wanted.to):tx.to===null&&receipt.to===null);
  ensure(tx.blockNumber===receipt.blockNumber&&same(tx.blockHash,receipt.blockHash));
  const block=await client.getBlock({blockNumber:receipt.blockNumber});ensure(same(block.hash,receipt.blockHash));
  if(receipt.status!=='success')return {state:'reverted'};
  if(index<2)ensure(same(receipt.contractAddress,expected.predictedAddress));
  else ensure(receipt.contractAddress===null);
  const latest=await client.getBlock();
  ensure(typeof latest.number==='bigint'&&latest.number>=receipt.blockNumber&&Math.abs(Math.floor(Date.now()/1000)-Number(latest.timestamp))<=120);
  const confirmations=latest.number-receipt.blockNumber+1n;
  return {state:confirmations>=3n?'confirmed':'confirming',confirmations:Number(confirmations>10000n?10000n:confirmations)};
}
export function createSafeDeploymentServer(client,input,artifacts,controlEvidence) {
  const plan=reconstructSafePlan(input,artifacts);
  if(controlEvidence)controlDeploymentHashes(plan,controlEvidence);
  const planHash=createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  const files=new Map([['/', ['index.html','text/html; charset=utf-8']],['/app.js',['app.js','text/javascript; charset=utf-8']],['/style.css',['style.css','text/css; charset=utf-8']],['/control',['control.html','text/html; charset=utf-8']],['/control.js',['control.js','text/javascript; charset=utf-8']]].map(([url,[file,type]])=>[url,{type,data:readFileSync(new URL(`./safe-deployment-ui/${file}`,import.meta.url))}]));
  let active=0;
  const server=createServer(async(req,res)=>{
    const send=(status,value,type='application/json; charset=utf-8')=>{res.writeHead(status,{'Content-Type':type});res.end(type.startsWith('application/json')?JSON.stringify(value):value);};
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if(req.headers.host!=='127.0.0.1:18741'||(req.headers.origin&&req.headers.origin!==origin)||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'Local same-origin requests only.'});
    if(req.method!=='GET'&&req.method!=='POST')return send(405,{error:'Unsupported method.'});
    if(!req.url||req.url.length>1024)return send(400,{error:'Invalid request.'});
    const url=new URL(req.url,origin);
    const controlRoutes={'/control/info':'GET','/control/proposal':'GET','/control/signature':'POST','/control/prepare':'POST','/control/result':'GET'};
    if(Object.hasOwn(controlRoutes,url.pathname)) {
      if(req.method!==controlRoutes[url.pathname])return send(405,{error:'Unsupported method.'});
      if(url.pathname==='/control/result'?(url.searchParams.getAll('hash').length!==1||[...url.searchParams.keys()].some(key=>key!=='hash')||!hashValid(url.searchParams.get('hash'))):!!url.search)return send(400,{error:'Invalid control parameters.'});
      if(url.pathname==='/control/info')return send(200,{configured:!!controlEvidence,planHash,safeAddress:plan.predictedAddresses.safe,owners:plan.owners,executor:plan.deployer});
      if(!controlEvidence)return send(412,{error:'Start safe:serve with --evidence pointing to the downloaded deployment JSON.'});
      if(active>=2)return send(503,{error:'A check is running. Try again shortly.'});
      active++;
      try {
        let body;
        if(req.method==='POST') {
          if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON body required.'});
          const parts=[];let size=0;for await(const part of req){size+=part.length;if(size>4096)return send(413,{error:'Body too large.'});parts.push(part);}
          try{body=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{return send(400,{error:'Invalid JSON.'});}
          const key=url.pathname==='/control/signature'?'signature':'signatures';
          if(!body||Object.keys(body).join(',')!==key)return send(400,{error:'Only the fixed control-test signature fields are accepted.'});
        }
        const result=url.pathname==='/control/proposal'?await prepareControlProposal(client,plan,artifacts,controlEvidence):url.pathname==='/control/signature'?await validateControlSignature(client,plan,artifacts,controlEvidence,body.signature):url.pathname==='/control/prepare'?await prepareControlExecution(client,plan,artifacts,controlEvidence,body.signatures):await verifyControlExecution(client,plan,artifacts,controlEvidence,url.searchParams.get('hash'));
        return send(200,result);
      } catch {return send(409,{error:'Control check failed. Verify the owner signatures, network, Safe nonce, gas balance and transaction hash. Recover an existing transaction before retrying; no settings were changed by this server.'});}
      finally{active--;}
    }
    if(req.method!=='GET')return send(405,{error:'Read-only server.'});
    const file=files.get(url.pathname);
    if(file&&!url.search)return send(200,file.data,file.type);
    if(url.pathname==='/plan'&&!url.search)return send(200,{plan,planHash});
    const allowed={ '/preflight':['step'], '/receipt':['step','hash'], '/verify':['hashes'] }[url.pathname];
    if(!allowed)return send(404,{error:'Not found.'});
    if(allowed.some(key=>url.searchParams.getAll(key).length!==1)||[...url.searchParams.keys()].some(key=>!allowed.includes(key)))return send(400,{error:'Invalid parameters.'});
    const step=url.searchParams.get('step');
    if(allowed.includes('step')&&!/^[012]$/.test(step??''))return send(400,{error:'Invalid step.'});
    const hash=url.searchParams.get('hash');
    if(allowed.includes('hash')&&!hashValid(hash))return send(400,{error:'Invalid hash.'});
    const hashes=url.searchParams.get('hashes')?.split(',');
    if(hashes&&(hashes.length!==3||!hashes.every(hashValid)))return send(400,{error:'Three deployment hashes required.'});
    if(active>=2)return send(503,{error:'A deployment check is already running. Try again shortly.'});
    active++;
    try {
      const result=url.pathname==='/preflight'?await preflightSafeStep(client,plan,artifacts,Number(step)):url.pathname==='/receipt'?await checkSafeReceipt(client,plan,Number(step),hash):await verifySafeDeployment(client,plan,artifacts,hashes);
      send(200,result);
    } catch {send(409,{error:'Check failed. Confirm the wallet, network, nonce, gas balance and deployment hashes. Do not resend an uncertain transaction; check its hash first.'});}
    finally {active--;}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;
  return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const args=process.argv.slice(2);if(![2,4].includes(args.length)||args[0]!=='--plan'||(args.length===4&&args[2]!=='--evidence'))throw new Error();
    const server=createSafeDeploymentServer(createConfiguredClient(),JSON.parse(readFileSync(args[1],'utf8')),loadSafeArtifacts(),args.length===4?JSON.parse(readFileSync(args[3],'utf8')):undefined);
    server.on('error',()=>{console.error('Could not start the local deployment page. Check port 18741 and configuration.');process.exitCode=1;});
    server.listen(18741,'127.0.0.1',()=>console.log(`Open ${origin}. Review the plan and approve each transaction in your wallet. Nothing is sent automatically.`));
    process.once('SIGINT',()=>server.close());process.once('SIGTERM',()=>server.close());
  } catch {console.error('Could not load the pinned Safe plan. Usage: npm run safe:serve -- --plan <plan.json> [--evidence <deployment-evidence.json>]');process.exitCode=1;}
}
