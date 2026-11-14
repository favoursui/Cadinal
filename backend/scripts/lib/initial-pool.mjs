import {encodeFunctionData,decodeFunctionData,decodeEventLog,keccak256,parseAbi,toHex,formatEther,zeroAddress,TransactionNotFoundError,TransactionReceiptNotFoundError} from 'viem';
const ensure=(v,m)=>{if(!v)throw Error(m);};
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
export const seedAbi=parseAbi([
 'function approve(address spender,uint256 amount) returns (bool)',
 'function allowance(address owner,address spender) view returns (uint256)',
 'function balanceOf(address owner) view returns (uint256)',
 'function decimals() view returns (uint8)',
 'function factory() view returns (address)', 'function WETH() view returns (address)',
 'function feeToSetter() view returns (address)','function feeTo() view returns (address)',
 'function getPair(address,address) view returns (address)',
 'function token0() view returns (address)','function token1() view returns (address)',
 'function addLiquidityETH(address token,uint256 amountTokenDesired,uint256 amountTokenMin,uint256 amountETHMin,address to,uint256 deadline) payable returns (uint256 amountToken,uint256 amountETH,uint256 liquidity)',
 'event PairCreated(address indexed token0,address indexed token1,address pair,uint256 pairCount)',
 'event Transfer(address indexed from,address indexed to,uint256 value)',
 'event Mint(address indexed sender,uint256 amount0,uint256 amount1)',
]);
async function snapshot(client){ensure(await client.getChainId()===19480,'Wrong chain');const b=await client.getBlock();const age=BigInt(Math.floor(Date.now()/1000))-b.timestamp;ensure(b.number!==null&&b.hash&&age>=-15n&&age<=120n,'Stale block');return b;}
async function canonical(client,b){ensure((await client.getBlock({blockNumber:b.number})).hash===b.hash,'Block reorg');}
const read=(client,address,functionName,args,blockNumber)=>client.readContract({address,abi:seedAbi,functionName,args,blockNumber});
async function identities(client,c,b){
 const hashes=await Promise.all(c.identities.map(async item=>{const code=await client.getCode({address:item.address,blockNumber:b.number});return code&&code!=='0x'&&keccak256(code)===item.codeHash;}));ensure(hashes.every(Boolean),'Contract identity mismatch');
 const [factory,wrapped,authority,fee,decimals,ownerCode]=await Promise.all([
 read(client,c.router,'factory',[],b.number),read(client,c.router,'WETH',[],b.number),read(client,c.factory,'feeToSetter',[],b.number),read(client,c.factory,'feeTo',[],b.number),read(client,c.token,'decimals',[],b.number),client.getCode({address:c.wallet,blockNumber:b.number})]);
 ensure(same(factory,c.factory)&&same(wrapped,c.wrapped)&&same(authority,c.authority)&&same(fee,zeroAddress)&&decimals===6&&(!ownerCode||ownerCode==='0x'),'Configuration mismatch');
}
export async function seedStatus(client,c){
 const b=await snapshot(client);await identities(client,c,b);
 const [pair,nativeBalance,tokenBalance,allowance]=await Promise.all([
 read(client,c.factory,'getPair',[c.wrapped,c.token],b.number),client.getBalance({address:c.wallet,blockNumber:b.number}),read(client,c.token,'balanceOf',[c.wallet],b.number),read(client,c.token,'allowance',[c.wallet,c.router],b.number)]);
 await canonical(client,b);return {pair,nativeBalance:nativeBalance.toString(),tokenBalance:tokenBalance.toString(),allowance:allowance.toString(),approvalRequired:allowance<c.tokenAmount,initialPoolAbsent:same(pair,zeroAddress),funded:nativeBalance>c.nativeAmount&&tokenBalance>=c.tokenAmount};
}
export async function prepareSeed(client,c,kind){
 ensure(['approval','deposit'].includes(kind),'Invalid action');const b=await snapshot(client);await identities(client,c,b);
 const [pair,nativeBalance,tokenBalance,allowance,nonce,pending,price]=await Promise.all([
 read(client,c.factory,'getPair',[c.wrapped,c.token],b.number),client.getBalance({address:c.wallet,blockNumber:b.number}),read(client,c.token,'balanceOf',[c.wallet],b.number),read(client,c.token,'allowance',[c.wallet,c.router],b.number),client.getTransactionCount({address:c.wallet,blockNumber:b.number}),client.getTransactionCount({address:c.wallet,blockTag:'pending'}),client.getGasPrice()]);
 ensure(same(pair,zeroAddress),'Pool already exists; do not initialize again');ensure(nonce===pending,'Pending wallet transaction');ensure(nativeBalance>c.nativeAmount&&tokenBalance>=c.tokenAmount,'Insufficient funding');ensure(price>0n,'Invalid gas price');
 const deadline=b.timestamp+120n;let data,to,value=0n,estimatedLiquidity;
 if(kind==='approval'){ensure(allowance<c.tokenAmount,'Approval already sufficient');to=c.token;data=encodeFunctionData({abi:seedAbi,functionName:'approve',args:[c.router,c.tokenAmount]});const simulated=await client.simulateContract({account:c.wallet,address:to,abi:seedAbi,functionName:'approve',args:[c.router,c.tokenAmount],blockNumber:b.number});ensure(simulated.result===true,'Approval simulation failed');}
 else{ensure(allowance>=c.tokenAmount,'Approve USDC first');to=c.router;value=c.nativeAmount;const args=[c.token,c.tokenAmount,c.tokenAmount,c.nativeAmount,c.wallet,deadline];data=encodeFunctionData({abi:seedAbi,functionName:'addLiquidityETH',args});
 const simulated=await client.simulateContract({account:c.wallet,address:to,abi:seedAbi,functionName:'addLiquidityETH',args,value,blockNumber:b.number});ensure(simulated.result[0]===c.tokenAmount&&simulated.result[1]===c.nativeAmount&&simulated.result[2]>0n,'Deposit simulation mismatch');estimatedLiquidity=simulated.result[2].toString();}
 const estimate=await client.estimateGas({account:c.wallet,to,data,value,blockNumber:b.number});ensure(estimate>0n&&estimate<8000000n,'Invalid gas estimate');
 const gas=(estimate*125n+99n)/100n+50000n,gasPrice=(price*125n+99n)/100n;ensure(nativeBalance>=c.nativeAmount+gas*gasPrice,'Keep gas above the 20 QMS deposit');await canonical(client,b);
 return {kind,expiresAt:Date.now()+15000,deadline:kind==='deposit'?deadline.toString():null,estimatedLiquidity,maximumGasCostQms:formatEther(gas*gasPrice),transaction:{from:c.wallet,to,chainId:'0x4c18',nonce:toHex(nonce),value:toHex(value),data,gas:toHex(gas),gasPrice:toHex(gasPrice)}};
}
export async function verifySeedReceipt(client,c,kind,hash){
 ensure(['approval','deposit'].includes(kind)&&/^0x[0-9a-fA-F]{64}$/.test(hash),'Invalid receipt request');const b=await snapshot(client);let tx,r;
 try{[tx,r]=await Promise.all([client.getTransaction({hash}),client.getTransactionReceipt({hash})]);}catch(e){if(e instanceof TransactionNotFoundError||e instanceof TransactionReceiptNotFoundError)return {state:'pending'};throw e;}
 ensure(same(tx.hash,hash)&&same(r.transactionHash,hash)&&same(tx.from,c.wallet)&&same(r.from,c.wallet)&&tx.chainId===19480&&same(tx.to,kind==='approval'?c.token:c.router)&&same(r.to,tx.to)&&tx.value===(kind==='approval'?0n:c.nativeAmount),'Unrelated transaction');
 const decoded=decodeFunctionData({abi:seedAbi,data:tx.input}),a=decoded.args;
 if(kind==='approval')ensure(decoded.functionName==='approve'&&same(a[0],c.router)&&a[1]===c.tokenAmount,'Wrong approval');
 else ensure(decoded.functionName==='addLiquidityETH'&&same(a[0],c.token)&&a[1]===c.tokenAmount&&a[2]===c.tokenAmount&&a[3]===c.nativeAmount&&same(a[4],c.wallet),'Wrong deposit');
 ensure(tx.blockNumber===r.blockNumber&&same(tx.blockHash,r.blockHash)&&b.number>=r.blockNumber&&same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Receipt reorg');
 if(r.status!=='success')return {state:'reverted'};const confirmations=Number(b.number-r.blockNumber+1n);if(confirmations<3)return {state:'confirming',confirmations};
 await identities(client,c,b);let evidence;
 if(kind==='approval'){const allowance=await read(client,c.token,'allowance',[c.wallet,c.router],b.number);evidence={allowance:allowance.toString(),approvalSufficient:allowance>=c.tokenAmount};}
 else{
 const pair=await read(client,c.factory,'getPair',[c.wrapped,c.token],b.number);ensure(!same(pair,zeroAddress),'Pair missing');
 const events=[];for(const log of r.logs){try{events.push({address:log.address,...decodeEventLog({abi:seedAbi,data:log.data,topics:log.topics,strict:true})});}catch{}}
 const created=events.filter(e=>same(e.address,c.factory)&&e.eventName==='PairCreated'&&same(e.args.pair,pair));ensure(created.length===1,'Transaction did not create this pool');
 const [token0,token1,factory,lpBalance,pairCode]=await Promise.all([read(client,pair,'token0',[],b.number),read(client,pair,'token1',[],b.number),read(client,pair,'factory',[],b.number),read(client,pair,'balanceOf',[c.wallet],b.number),client.getCode({address:pair,blockNumber:b.number})]);
 ensure(same(factory,c.factory)&&[token0,token1].some(t=>same(t,c.token))&&[token0,token1].some(t=>same(t,c.wrapped))&&same(created[0].args.token0,token0)&&same(created[0].args.token1,token1)&&pairCode&&keccak256(pairCode)===c.pairHash,'Pair identity mismatch');
 const mints=events.filter(e=>same(e.address,pair)&&e.eventName==='Mint');ensure(mints.length===1&&same(mints[0].args.sender,c.router)&&mints[0].args.amount0===(same(token0,c.token)?c.tokenAmount:c.nativeAmount)&&mints[0].args.amount1===(same(token1,c.token)?c.tokenAmount:c.nativeAmount),'Mint amounts mismatch');
 const transfers=events.filter(e=>same(e.address,pair)&&e.eventName==='Transfer'&&same(e.args.from,zeroAddress)&&same(e.args.to,c.wallet));ensure(transfers.length===1&&transfers[0].args.value>0n,'LP recipient mismatch');
 evidence={status:'initial-pool-checks-passed',pair,wallet:c.wallet,nativeAmount:c.nativeAmount.toString(),tokenAmount:c.tokenAmount.toString(),lpMinted:transfers[0].args.value.toString(),currentLpBalance:lpBalance.toString(),chainId:19480,transactionHash:hash,blockNumber:r.blockNumber.toString(),blockHash:r.blockHash,checkedAt:new Date().toISOString(),mainnetApproved:false};
 }
 await canonical(client,b);ensure(same((await client.getBlock({blockNumber:r.blockNumber})).hash,r.blockHash),'Receipt reorg');return {state:'confirmed',confirmations,...evidence};
}
