import {isDeepStrictEqual} from 'node:util';
import {formatEther,keccak256,parseAbi,toHex,zeroAddress,TransactionNotFoundError,TransactionReceiptNotFoundError} from 'viem';
import {buildDeploymentPlan} from './cadinal-amm-plan.mjs';
const ensure=(v,m)=>{if(!v)throw Error(m);};
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const abi=parseAbi(['function feeToSetter() view returns (address)','function feeTo() view returns (address)','function allPairsLength() view returns (uint256)','function factory() view returns (address)','function WETH() view returns (address)']);
export function reconstructAmmPlan(plan,artifacts,wrapped){
 const expected=buildDeploymentPlan({chainId:plan.chainId,deployer:plan.deployer,feeAuthority:plan.feeAuthority,nonce:plan.transactions?.[0]?.transaction?.nonce},artifacts,wrapped.address);
 for(const key of Object.keys(expected))ensure(isDeepStrictEqual(plan[key],expected[key]),'Plan mismatch');return expected;
}
async function snapshot(client){ensure(await client.getChainId()===19480,'Wrong chain');const b=await client.getBlock();const age=BigInt(Math.floor(Date.now()/1000))-b.timestamp;ensure(b.number!==null&&b.hash&&age>=-15n&&age<=120n,'Stale snapshot');return b;}
async function state(client,plan,index,blockNumber){
 const address=plan.transactions[index].predictedAddress;
 const [code,simulation]=await Promise.all([client.getCode({address,blockNumber}),client.call({account:plan.deployer,data:plan.transactions[index].transaction.data,blockNumber})]);
 ensure(code&&code!=='0x'&&same(code,simulation.data),'Runtime mismatch');
 const read=functionName=>client.readContract({address,abi,functionName,blockNumber});
 if(index===0){const [authority,fee,count]=await Promise.all([read('feeToSetter'),read('feeTo'),read('allPairsLength')]);ensure(same(authority,plan.feeAuthority)&&same(fee,zeroAddress)&&count===0n,'Factory state mismatch');}
 else{const [factory,wrapped]=await Promise.all([read('factory'),read('WETH')]);ensure(same(factory,plan.predictedAddresses.factory)&&same(wrapped,plan.wrappedNative),'Router linkage mismatch');}
}
export async function checkAmmReceipt(client,plan,index,hash){
 ensure([0,1].includes(index)&&/^0x[0-9a-fA-F]{64}$/.test(hash),'Invalid receipt request');
 const b=await snapshot(client);let tx,r;
 try{[tx,r]=await Promise.all([client.getTransaction({hash}),client.getTransactionReceipt({hash})]);}catch(e){if(e instanceof TransactionNotFoundError||e instanceof TransactionReceiptNotFoundError)return {state:'pending'};throw e;}
 const step=plan.transactions[index];
 ensure(same(tx.hash,hash)&&same(r.transactionHash,hash)&&same(tx.from,plan.deployer)&&same(r.from,plan.deployer)&&tx.to===null&&r.to===null&&tx.chainId===19480&&BigInt(tx.nonce)===BigInt(step.transaction.nonce)&&tx.value===0n&&same(tx.input,step.transaction.data),'Unrelated transaction');
 ensure(tx.blockNumber===r.blockNumber&&same(tx.blockHash,r.blockHash)&&same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Receipt reorg');
 if(r.status!=='success')return {state:'reverted'};
 ensure(same(r.contractAddress,step.predictedAddress)&&b.number>=r.blockNumber,'Wrong contract');
 const confirmations=Number(b.number-r.blockNumber+1n);if(confirmations<3)return {state:'confirming',confirmations};
 await state(client,plan,index,b.number);
 ensure(same((await client.getBlock({blockNumber:b.number})).hash,b.hash)&&same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Snapshot reorg');
 return {state:'confirmed',confirmations};
}
export async function preflightAmmStep(client,input,artifacts,wrapped,index,factoryHash,checkAuthority){
 const plan=reconstructAmmPlan(input,artifacts,wrapped);ensure([0,1].includes(index),'Invalid step');
 if(index===1)ensure((await checkAmmReceipt(client,plan,0,factoryHash)).state==='confirmed','Factory must be verified first');
 await checkAuthority();
 const b=await snapshot(client),blockNumber=b.number,step=plan.transactions[index];
 const [nonce,pending,balance,price,wrappedCode,deployerCode,codes]=await Promise.all([
 client.getTransactionCount({address:plan.deployer,blockNumber}),client.getTransactionCount({address:plan.deployer,blockTag:'pending'}),client.getBalance({address:plan.deployer,blockNumber}),client.getGasPrice(),client.getCode({address:wrapped.address,blockNumber}),client.getCode({address:plan.deployer,blockNumber}),Promise.all(plan.transactions.map(s=>client.getCode({address:s.predictedAddress,blockNumber}))) ]);
 ensure(BigInt(nonce)===BigInt(step.transaction.nonce)&&pending===nonce,'Nonce changed or pending transaction');
 ensure(!deployerCode||deployerCode==='0x','Deployer must be an EOA');ensure(wrappedCode&&keccak256(wrappedCode)===wrapped.codeHash,'Wrapped native mismatch');
 for(let i=index;i<2;i++)ensure(!codes[i]||codes[i]==='0x','Contract already exists; recover its receipt');
 if(index===1)await state(client,plan,0,blockNumber);
 const request={account:plan.deployer,data:step.transaction.data,value:0n,blockNumber};
 const [estimate,simulation]=await Promise.all([client.estimateGas(request),client.call(request)]);
 ensure(estimate>0n&&estimate<=12000000n&&price>0n&&simulation.data&&simulation.data!=='0x','Invalid simulation');
 const gas=(estimate*125n+99n)/100n,gasPrice=(price*125n+99n)/100n;ensure(balance>=gas*gasPrice,'Insufficient gas balance');
 ensure(same((await client.getBlock({blockNumber})).hash,b.hash),'Snapshot reorg');
 return {expiresAt:Date.now()+30000,maximumGasCostQms:formatEther(gas*gasPrice),transaction:{from:plan.deployer,chainId:'0x4c18',nonce:toHex(nonce),value:'0x0',data:step.transaction.data,gas:toHex(gas),gasPrice:toHex(gasPrice)}};
}
