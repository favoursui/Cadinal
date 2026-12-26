import {readFileSync} from 'node:fs';
import {parseAbi,parseUnits,formatUnits,encodeFunctionData,decodeEventLog,keccak256,getContractAddress,encodePacked,toHex,zeroAddress,TransactionNotFoundError,TransactionReceiptNotFoundError} from 'viem';
import {QWAP} from '../../dist/apps/api/src/adapters/qwap-registry.js';
export const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const check=(ok,message)=>{if(!ok)throw Error(message);};
export const abi=parseAbi([
 'function factory() view returns(address)','function WETH() view returns(address)','function feeToSetter() view returns(address)',
 'function decimals() view returns(uint8)','function balanceOf(address) view returns(uint256)','function allowance(address,address) view returns(uint256)','function approve(address,uint256) returns(bool)',
 'function getPair(address,address) view returns(address)','function token0() view returns(address)','function token1() view returns(address)','function totalSupply() view returns(uint256)','function getReserves() view returns(uint112,uint112,uint32)',
 'function addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256) returns(uint256,uint256,uint256)',
 'event Mint(address indexed sender,uint256 amount0,uint256 amount1)','event Transfer(address indexed from,address indexed to,uint256 value)',
]);
export function depositConfig(){
 const pair=JSON.parse(readFileSync(new URL('../../contracts/artifacts/cadinal-amm/CadinalPair.json',import.meta.url)));
 check(keccak256(pair.bytecode)==='0x9d7938a3aed9a1642df3b442c382c35b761823ae9a6a85362f94540c7e040ecf','Rebuild the pinned Cadinal pair artifact');
 return {chainId:19480,wallet:'0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51',factory:'0x0EBd9c9523fBD5F4DaCC7c46EC56E7e4A215792a',router:'0x7f627910EcD3e89aAb79519C90Cb6CAa96e327c1',factoryHash:'0x5fad43fd93b2fa69bcfbaade36a9efad3aa62d24cdf038b1288f34542a3a449f',routerHash:'0x147eb2d0ac7320e60dcc5cf06be48dd9f6343502b05e76c6cac47d5bf8b19277',authority:'0xc62CB5254AD70faE291ad5Fc796065E8cFe69aAa',wrapped:QWAP.tokens[0].address,tokens:QWAP.tokens,pairInitHash:keccak256(pair.bytecode),pairHash:keccak256(pair.runtimeBytecode)};
}
export function selection(c,input){
 check(input&&Object.keys(input).sort().join(',')==='amountA,amountB,tokenA,tokenB','Invalid selection');
 const tokens=['tokenA','tokenB'].map(k=>c.tokens.find(t=>same(t.address,input[k])));check(tokens.every(Boolean)&&!same(tokens[0].address,tokens[1].address),'Select two different supported tokens');
 const amounts=['amountA','amountB'].map((k,i)=>{const s=input[k];check(typeof s==='string'&&s.length<=80&&/^(0|[1-9]\d*)(\.\d+)?$/.test(s),'Enter plain decimal amounts');check((s.split('.')[1]?.length||0)<=tokens[i].decimals,'Too many decimal places');const n=parseUnits(s,tokens[i].decimals);check(n>0n&&n<(1n<<112n),'Amount out of range');return n;});return {tokens,amounts};
}
const read=(client,address,functionName,args,blockNumber)=>client.readContract({address,abi,functionName,args,blockNumber});
async function snapshot(client){check(await client.getChainId()===19480,'Wrong chain');const b=await client.getBlock();const age=BigInt(Math.floor(Date.now()/1000))-b.timestamp;check(b.number!==null&&b.hash&&age>=-15n&&age<=120n,'RPC snapshot is stale');return b;}
async function canonical(client,b){check((await client.getBlock({blockNumber:b.number})).hash===b.hash,'Please refresh the pool preview');}
async function identities(client,c,tokens,b){
 const all=[{address:c.router,codeHash:c.routerHash},{address:c.factory,codeHash:c.factoryHash},...tokens];
 await Promise.all(all.map(async t=>check(keccak256(await client.getCode({address:t.address,blockNumber:b.number})||'0x')===t.codeHash,'Contract identity mismatch')));
 const [factory,wrapped,authority,...decimals]=await Promise.all([read(client,c.router,'factory',[],b.number),read(client,c.router,'WETH',[],b.number),read(client,c.factory,'feeToSetter',[],b.number),...tokens.map(t=>read(client,t.address,'decimals',[],b.number))]);
 check(same(factory,c.factory)&&same(wrapped,c.wrapped)&&same(authority,c.authority)&&tokens.every((t,i)=>t.decimals===decimals[i]),'Contract configuration mismatch');
}
export async function previewDeposit(client,c,input){
 const {tokens,amounts}=selection(c,input),b=await snapshot(client);await identities(client,c,tokens,b);
 const [pair,balances,allowances,native]=await Promise.all([read(client,c.factory,'getPair',tokens.map(t=>t.address),b.number),Promise.all(tokens.map(t=>read(client,t.address,'balanceOf',[c.wallet],b.number))),Promise.all(tokens.map(t=>read(client,t.address,'allowance',[c.wallet,c.router],b.number))),client.getBalance({address:c.wallet,blockNumber:b.number})]);
 const ordered=tokens.map(t=>t.address).sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()));const predicted=getContractAddress({opcode:'CREATE2',from:c.factory,salt:keccak256(encodePacked(['address','address'],ordered)),bytecodeHash:c.pairInitHash});
 let initial=true,desired=[...amounts],expected=[...amounts];
 if(!same(pair,zeroAddress)){
  check(same(pair,predicted),'Unexpected pair address');check(keccak256(await client.getCode({address:pair,blockNumber:b.number})||'0x')===c.pairHash,'Unexpected pair runtime');
  const [factory,t0,t1,reserves,supply]=await Promise.all([read(client,pair,'factory',[],b.number),read(client,pair,'token0',[],b.number),read(client,pair,'token1',[],b.number),read(client,pair,'getReserves',[],b.number),read(client,pair,'totalSupply',[],b.number)]);
  check(same(factory,c.factory)&&same(t0,ordered[0])&&same(t1,ordered[1]),'Unexpected pair tokens');
  initial=supply===0n;const r=same(tokens[0].address,t0)?[reserves[0],reserves[1]]:[reserves[1],reserves[0]];
  if(initial)check(r.every(n=>n===0n),'Empty pool has unexpected reserves');
  else{check(r.every(n=>n>0n),'Pool has empty reserves');const optimalB=desired[0]*r[1]/r[0];if(optimalB<=desired[1]){desired[1]=optimalB;}else{desired[0]=desired[1]*r[0]/r[1];}expected=[...desired];check(expected.every(n=>n>0n&&n<(1n<<112n)),'Amount too small or large');}
 }
 if(initial){const dust=await Promise.all(tokens.map(t=>read(client,t.address,'balanceOf',[predicted],b.number)));check(dust.every(n=>n===0n),'Pool has donated tokens; review it before initializing');}
 const minimum=initial?expected:expected.map(n=>n*995n/1000n);check(minimum.every(n=>n>0n),'Amounts too small');
 await canonical(client,b);
 return {input,blockNumber:b.number.toString(),blockHash:b.hash,pair:predicted,initial,tokens,desired:desired.map(String),expected:expected.map(String),minimum:minimum.map(String),amountA:formatUnits(desired[0],tokens[0].decimals),amountB:formatUnits(desired[1],tokens[1].decimals),balances:balances.map(String),balanceLabels:balances.map((n,i)=>formatUnits(n,tokens[i].decimals)),allowances:allowances.map(String),funded:balances.every((n,i)=>n>=desired[i]),nativeBalance:native.toString(),approvalRequired:allowances.map((n,i)=>n<desired[i]),expiresAt:Date.now()+20000};
}
export async function prepareDeposit(client,c,input,kind){
 check(['approvalA','approvalB','deposit'].includes(kind),'Invalid action');const p=await previewDeposit(client,c,input);check(p.funded,'Insufficient token balance');
 const blockNumber=BigInt(p.blockNumber),desired=p.desired.map(BigInt),minimum=p.minimum.map(BigInt);
 const [nonce,pending,gasPrice,block]=await Promise.all([client.getTransactionCount({address:c.wallet,blockNumber}),client.getTransactionCount({address:c.wallet,blockTag:'pending'}),client.getGasPrice(),client.getBlock({blockNumber})]);check(nonce===pending&&gasPrice>0n,'Pending transaction or unavailable gas price');
 let to,data,args,functionName,resetApproval=false,estimatedLiquidity;
 if(kind==='deposit'){
  check(p.approvalRequired.every(v=>!v),'Approve both assets first');functionName='addLiquidity';to=c.router;
  args=[...p.tokens.map(t=>t.address),...desired,...minimum,c.wallet,block.timestamp+120n];
 }else{const i=kind==='approvalA'?0:1;check(p.approvalRequired[i],'Approval already sufficient');to=p.tokens[i].address;functionName='approve';resetApproval=BigInt(p.allowances[i])>0n;args=[c.router,resetApproval?0n:desired[i]];}
 data=encodeFunctionData({abi,functionName,args});const simulated=await client.simulateContract({account:c.wallet,address:to,abi,functionName,args,blockNumber});
 if(kind==='deposit'){check(simulated.result[2]>0n&&simulated.result[0]===BigInt(p.expected[0])&&simulated.result[1]===BigInt(p.expected[1]),'Deposit simulation mismatch');estimatedLiquidity=simulated.result[2].toString();}else check(simulated.result===true,'Approval simulation failed');
 const estimate=await client.estimateGas({account:c.wallet,to,data,value:0n,blockNumber});check(estimate>0n&&estimate<8000000n,'Invalid gas estimate');const gas=(estimate*125n+99n)/100n+50000n,price=(gasPrice*125n+99n)/100n;
 check(BigInt(p.nativeBalance)>=gas*price,'Keep native QMS for gas');await canonical(client,{number:blockNumber,hash:p.blockHash});
 return {kind,preview:p,resetApproval,estimatedLiquidity,expiresAt:Date.now()+15000,transaction:{from:c.wallet,to,chainId:'0x4c18',nonce:toHex(nonce),value:'0x0',data,gas:toHex(gas),gasPrice:toHex(price)}};
}
export async function verifyDeposit(client,c,ticket,hash){
 check(/^0x[0-9a-fA-F]{64}$/.test(hash),'Invalid transaction hash');const b=await snapshot(client);let tx,r;
 try{[tx,r]=await Promise.all([client.getTransaction({hash}),client.getTransactionReceipt({hash})]);}catch(e){if(e instanceof TransactionNotFoundError||e instanceof TransactionReceiptNotFoundError)return {state:'pending'};throw e;}
 const t=ticket.transaction;check(same(tx.hash,hash)&&same(r.transactionHash,hash)&&same(tx.from,c.wallet)&&same(r.from,c.wallet)&&same(tx.to,t.to)&&same(r.to,t.to)&&same(tx.input,t.data)&&tx.value===0n&&tx.chainId===19480&&BigInt(tx.nonce)===BigInt(t.nonce),'Transaction does not match the prepared deposit or approval');
 check(tx.blockNumber===r.blockNumber&&same(tx.blockHash,r.blockHash)&&same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Receipt reorg');if(r.status!=='success')return {state:'reverted'};
 const confirmations=Number(b.number-r.blockNumber+1n);if(confirmations<3)return {state:'confirming',confirmations};
 await identities(client,c,ticket.preview.tokens,b);let evidence={};
 if(ticket.kind==='approvalA'||ticket.kind==='approvalB'){const i=ticket.kind==='approvalA'?0:1;const allowance=await read(client,ticket.preview.tokens[i].address,'allowance',[c.wallet,c.router],b.number);check(allowance>=BigInt(ticket.preview.desired[i]),'Approval did not grant the reviewed amount');evidence={approvalSufficient:true,token:ticket.preview.tokens[i].address,allowance:allowance.toString()};}
 if(ticket.kind==='deposit'){
  const p=ticket.preview,pair=await read(client,c.factory,'getPair',p.tokens.map(t=>t.address),b.number);check(same(pair,p.pair)&&keccak256(await client.getCode({address:pair,blockNumber:b.number})||'0x')===c.pairHash,'Pool identity mismatch');
  const events=r.logs.filter(l=>same(l.address,pair)).flatMap(l=>{try{return [decodeEventLog({abi,data:l.data,topics:l.topics})];}catch{return [];}});
  const mints=events.filter(e=>e.eventName==='Mint'&&same(e.args.sender,c.router)),lp=events.filter(e=>e.eventName==='Transfer'&&same(e.args.from,zeroAddress)&&same(e.args.to,c.wallet));check(mints.length===1&&lp.length===1&&lp[0].args.value>0n,'LP mint evidence missing');
  const forward=p.tokens[0].address.toLowerCase()<p.tokens[1].address.toLowerCase(),m=mints[0].args,amounts=forward?[m.amount0,m.amount1]:[m.amount1,m.amount0];
  check(amounts.every((n,i)=>n>=BigInt(p.minimum[i])&&n<=BigInt(p.desired[i])),'Mint amounts outside reviewed bounds');
  evidence={status:'cadinal-deposit-checks-passed',pair,tokenA:p.tokens[0].address,tokenB:p.tokens[1].address,amounts:amounts.map(String),lpMinted:lp[0].args.value.toString()};
 }
 await canonical(client,b);check(same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Receipt reorg');
 return {state:'confirmed',confirmations,chainId:19480,wallet:c.wallet,factory:c.factory,router:c.router,transactionHash:hash,kind:ticket.kind,blockNumber:r.blockNumber.toString(),blockHash:r.blockHash,...evidence,checkedAt:new Date().toISOString(),registryUpdated:false,mainnetApproved:false};
}
