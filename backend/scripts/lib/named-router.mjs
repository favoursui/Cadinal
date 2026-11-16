import {isDeepStrictEqual} from 'node:util';
import {encodeDeployData,getContractAddress,parseAbi,keccak256,toHex,formatEther,zeroAddress,TransactionNotFoundError,TransactionReceiptNotFoundError} from 'viem';
const ensure=(v,m)=>{if(!v)throw Error(m);};
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const abi=parseAbi(['constructor(address factory,address wrappedNative)','function factory() view returns (address)','function WETH() view returns (address)','function feeToSetter() view returns (address)','function feeTo() view returns (address)','function getPair(address,address) view returns (address)']);
export const NAMED_ROUTER_HASH='0xe0f0782d75b4f44b88f26229c8f7892273bc95148a5fa10862a405393164f1d1';
export function namedRouterPlan(c,artifact,nonce){
 ensure(typeof nonce==='string'&&/^(0|[1-9][0-9]*)$/.test(nonce)&&BigInt(nonce)<BigInt(Number.MAX_SAFE_INTEGER),'Invalid nonce');
 ensure(artifact.contractName==='CadinalRouter'&&keccak256(artifact.bytecode)===NAMED_ROUTER_HASH,'Unexpected artifact');
 const predicted=getContractAddress({from:c.deployer,nonce:BigInt(nonce)});
 return {schemaVersion:1,chainId:19480,contractName:'CadinalRouter',deployer:c.deployer,feeAuthority:c.authority,factory:c.factory,wrappedNative:c.wrapped,existingPool:c.pool,nonce,creationCodeHash:NAMED_ROUTER_HASH,predictedAddresses:{router:predicted},transactions:[{step:'router',predictedAddress:predicted,transaction:{chainId:19480,from:c.deployer,nonce,value:'0',data:encodeDeployData({abi,bytecode:artifact.bytecode,args:[c.factory,c.wrapped]})}}],registryUpdated:false};
}
export function reconstructNamedPlan(c,artifact,plan){const expected=namedRouterPlan(c,artifact,plan.nonce);ensure(isDeepStrictEqual(plan,expected),'Plan mismatch');return expected;}
async function checkedBlock(client,c){
 ensure(await client.getChainId()===19480,'Wrong chain');const b=await client.getBlock();const age=BigInt(Math.floor(Date.now()/1000))-b.timestamp;ensure(b.number!==null&&b.hash&&age>=-15n&&age<=120n,'Stale block');
 for(const identity of c.identities){const code=await client.getCode({address:identity.address,blockNumber:b.number});ensure(code&&keccak256(code)===identity.codeHash,'Existing contract mismatch');}
 const read=(functionName,args=[])=>client.readContract({address:c.factory,abi,functionName,args,blockNumber:b.number});
 const [authority,fee,pair]=await Promise.all([read('feeToSetter'),read('feeTo'),read('getPair',[c.wrapped,c.token])]);ensure(same(authority,c.authority)&&same(fee,zeroAddress)&&same(pair,c.pool),'Existing factory configuration changed');return b;
}
async function canonical(client,b){ensure(same((await client.getBlock({blockNumber:b.number})).hash,b.hash),'Block reorg');}
export async function preflightNamedRouter(client,c,artifact,input){
 const plan=reconstructNamedPlan(c,artifact,input),b=await checkedBlock(client,c),step=plan.transactions[0];
 const [nonce,pending,balance,price,code,ownerCode]=await Promise.all([client.getTransactionCount({address:c.deployer,blockNumber:b.number}),client.getTransactionCount({address:c.deployer,blockTag:'pending'}),client.getBalance({address:c.deployer,blockNumber:b.number}),client.getGasPrice(),client.getCode({address:step.predictedAddress,blockNumber:b.number}),client.getCode({address:c.deployer,blockNumber:b.number})]);
 ensure(BigInt(nonce)===BigInt(plan.nonce)&&pending===nonce,'Nonce changed or pending transaction');ensure(!code||code==='0x','Router already exists; recover its transaction');ensure(!ownerCode||ownerCode==='0x','Only EOA deployer supported');
 const request={account:c.deployer,data:step.transaction.data,value:0n,blockNumber:b.number};const [gasEstimate,simulation]=await Promise.all([client.estimateGas(request),client.call(request)]);ensure(gasEstimate>0n&&gasEstimate<8000000n&&price>0n&&simulation.data&&simulation.data!=='0x','Creation simulation failed');
 const gas=(gasEstimate*125n+99n)/100n,gasPrice=(price*125n+99n)/100n;ensure(balance>=gas*gasPrice,'Insufficient gas balance');await canonical(client,b);
 return {expiresAt:Date.now()+30000,maximumGasCostQms:formatEther(gas*gasPrice),transaction:{from:c.deployer,chainId:'0x4c18',nonce:toHex(nonce),value:'0x0',data:step.transaction.data,gas:toHex(gas),gasPrice:toHex(gasPrice)}};
}
export async function verifyNamedRouter(client,c,artifact,input,hash){
 const plan=reconstructNamedPlan(c,artifact,input);ensure(/^0x[0-9a-fA-F]{64}$/.test(hash),'Invalid hash');const b=await checkedBlock(client,c);let tx,r;
 try{[tx,r]=await Promise.all([client.getTransaction({hash}),client.getTransactionReceipt({hash})]);}catch(e){if(e instanceof TransactionNotFoundError||e instanceof TransactionReceiptNotFoundError)return {state:'pending'};throw e;}
 const wanted=plan.transactions[0];
 ensure(same(tx.hash,hash)&&same(r.transactionHash,hash)&&same(tx.from,c.deployer)&&same(r.from,c.deployer)&&tx.chainId===19480&&tx.to===null&&r.to===null&&tx.value===0n&&BigInt(tx.nonce)===BigInt(plan.nonce)&&same(tx.input,wanted.transaction.data),'Unrelated transaction');
 ensure(tx.blockNumber===r.blockNumber&&same(tx.blockHash,r.blockHash)&&same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash)&&b.number>=r.blockNumber,'Receipt reorg');if(r.status!=='success')return {state:'reverted'};
 ensure(same(r.contractAddress,wanted.predictedAddress),'Wrong contract address');const confirmations=Number(b.number-r.blockNumber+1n);if(confirmations<3)return {state:'confirming',confirmations};
 const address=wanted.predictedAddress;
 const [code,simulation,factory,wrapped]=await Promise.all([client.getCode({address,blockNumber:b.number}),client.call({account:c.deployer,data:wanted.transaction.data,blockNumber:b.number}),client.readContract({address,abi,functionName:'factory',blockNumber:b.number}),client.readContract({address,abi,functionName:'WETH',blockNumber:b.number})]);
 ensure(code&&code!=='0x'&&same(code,simulation.data)&&same(factory,c.factory)&&same(wrapped,c.wrapped),'Router runtime or linkage mismatch');await canonical(client,b);ensure(same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Receipt reorg');
 return {state:'confirmed',confirmations,status:'cadinal-router-checks-passed',chainId:19480,contractName:'CadinalRouter',router:address,factory,wrappedNative:wrapped,existingPool:c.pool,runtimeCodeHash:keccak256(code),creationCodeHash:NAMED_ROUTER_HASH,transactionHash:hash,blockNumber:r.blockNumber.toString(),blockHash:r.blockHash,checkedAt:new Date().toISOString(),limitations:{sourceVerificationComplete:false,registryUpdated:false,mainnetApproved:false}};
}
