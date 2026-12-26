import {concat,decodeFunctionData,decodeEventLog,encodeFunctionData,formatEther,getAddress,hashTypedData,parseAbi,recoverTypedDataAddress,toHex,zeroAddress,ContractFunctionRevertedError,TransactionReceiptNotFoundError,TransactionNotFoundError} from 'viem';
import {reconstructSafePlan} from './safe-preflight.mjs';
import {verifySafeDeployment} from './verify-safe-deployment.mjs';
const ensure=(condition,message='Safe control check failed')=>{if(!condition)throw Error(message);};
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
export const controlAbi=parseAbi([
 'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) returns (bool success)',
 'event ExecutionSuccess(bytes32 indexed txHash,uint256 payment)',
 'event ExecutionFailure(bytes32 indexed txHash,uint256 payment)',
]);
export function controlTypedData(plan){return {
 domain:{chainId:19480,verifyingContract:plan.predictedAddresses.safe},primaryType:'SafeTx',
 types:{EIP712Domain:[{name:'chainId',type:'uint256'},{name:'verifyingContract',type:'address'}],SafeTx:[{name:'to',type:'address'},{name:'value',type:'uint256'},{name:'data',type:'bytes'},{name:'operation',type:'uint8'},{name:'safeTxGas',type:'uint256'},{name:'baseGas',type:'uint256'},{name:'gasPrice',type:'uint256'},{name:'gasToken',type:'address'},{name:'refundReceiver',type:'address'},{name:'nonce',type:'uint256'}]},
 message:{to:plan.deployer,value:'0',data:'0x',operation:0,safeTxGas:'0',baseGas:'0',gasPrice:'0',gasToken:zeroAddress,refundReceiver:zeroAddress,nonce:'0'},
};}
export function controlDeploymentHashes(plan,evidence){
 ensure(evidence?.status==='safe-deployment-checks-passed'&&evidence.chainId===19480&&same(evidence.safeAddress,plan.predictedAddresses.safe)&&evidence.threshold===2,'Deployment evidence does not match this Safe');
 ensure(Array.isArray(evidence.owners)&&evidence.owners.length===3&&evidence.owners.every((owner,i)=>same(owner,plan.owners[i])),'Evidence owners do not match');
 ensure(Array.isArray(evidence.evidence)&&evidence.evidence.length===3,'Three deployment receipts required');
 return evidence.evidence.map((item,i)=>{ensure(item.step===plan.transactions[i].step&&same(item.address,plan.transactions[i].predictedAddress)&&/^0x[0-9a-fA-F]{64}$/.test(item.transactionHash),'Invalid deployment evidence');return item.transactionHash;});
}
export async function recoverControlSigners(plan,signatures){
 ensure(Array.isArray(signatures)&&signatures.length>=1&&signatures.length<=2,'Provide one or two signatures');
 const typedData=controlTypedData(plan),signers=[];
 for(const signature of signatures){
  ensure(typeof signature==='string'&&/^0x[0-9a-fA-F]{128}(1b|1c)$/i.test(signature),'Only EIP-712 EOA signatures are supported');
  const s=BigInt('0x'+signature.slice(66,130));ensure(s>0n&&s<=0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,'Noncanonical signature');
  const owner=getAddress(await recoverTypedDataAddress({...typedData,signature}));
  ensure(plan.owners.some(address=>same(address,owner))&&!signers.some(item=>same(item.owner,owner)),'Signatures must be from distinct configured owners');
  signers.push({owner,signature});
 }
 return signers.sort((a,b)=>a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()));
}
const args=(plan,signatures)=>[plan.deployer,0n,'0x',0,0n,0n,0n,zeroAddress,zeroAddress,signatures];
async function checkedState(client,input,artifacts,evidence,nonce){
 const plan=reconstructSafePlan(input,artifacts),hashes=controlDeploymentHashes(plan,evidence);
 const verified=await verifySafeDeployment(client,plan,artifacts,hashes,Date.now,nonce);
 const blockNumber=BigInt(verified.snapshot.blockNumber);
 const codes=await Promise.all(plan.owners.map(address=>client.getCode({address,blockNumber})));
 ensure(codes.every(code=>!code||code==='0x'),'This test supports ordinary EOA owners only');
 ensure(same((await client.getBlock({blockNumber})).hash,verified.snapshot.blockHash),'Snapshot changed');
 return {plan,verified,blockNumber};
}
export async function prepareControlProposal(client,plan,artifacts,evidence){
 const state=await checkedState(client,plan,artifacts,evidence,0n);
 const typedData=controlTypedData(state.plan);
 return {safeAddress:state.plan.predictedAddresses.safe,owners:state.plan.owners,executor:state.plan.deployer,typedData,safeTxHash:hashTypedData(typedData),snapshot:state.verified.snapshot};
}
export async function validateControlSignature(client,plan,artifacts,evidence,signature){
 await checkedState(client,plan,artifacts,evidence,0n);
 const [signer]=await recoverControlSigners(plan,[signature]);return {...signer,safeTxHash:hashTypedData(controlTypedData(plan))};
}
async function rejectSingleSignature(client,plan,signature,blockNumber){
 try{await client.simulateContract({address:plan.predictedAddresses.safe,abi:controlAbi,functionName:'execTransaction',args:args(plan,signature),account:plan.deployer,blockNumber});}
 catch(error){const cause=error.walk?.(item=>item instanceof ContractFunctionRevertedError);if(cause?.reason==='GS020'||(cause?.data?.errorName==='Error'&&cause.data.args?.[0]==='GS020'))return true;throw error;}
 throw Error('Single-signature rejection was not established');
}
export async function prepareControlExecution(client,input,artifacts,evidence,signatures){
 const {plan,verified,blockNumber}=await checkedState(client,input,artifacts,evidence,0n);
 const signers=await recoverControlSigners(plan,signatures);ensure(signers.length===2,'Two distinct signatures are required');
 await rejectSingleSignature(client,plan,signers[0].signature,blockNumber);
 const packed=concat(signers.map(item=>item.signature));
 const data=encodeFunctionData({abi:controlAbi,functionName:'execTransaction',args:args(plan,packed)});
 const [simulation,estimate,price,balance,nonce,pendingNonce]=await Promise.all([
  client.simulateContract({address:plan.predictedAddresses.safe,abi:controlAbi,functionName:'execTransaction',args:args(plan,packed),account:plan.deployer,blockNumber}),
  client.estimateGas({account:plan.deployer,to:plan.predictedAddresses.safe,data,value:0n,blockNumber}),client.getGasPrice(),client.getBalance({address:plan.deployer,blockNumber}),
  client.getTransactionCount({address:plan.deployer,blockNumber}),client.getTransactionCount({address:plan.deployer,blockTag:'pending'}),
 ]);
 ensure(simulation.result===true&&estimate>0n&&estimate<=1000000n&&price>0n&&nonce===pendingNonce,'Simulation, gas, or executor nonce check failed');
 const gas=(estimate*125n+99n)/100n,gasPrice=(price*125n+99n)/100n;ensure(balance>=gas*gasPrice,'Executor needs QMS for gas');
 ensure(same((await client.getBlock({blockNumber})).hash,verified.snapshot.blockHash),'Snapshot changed');
 const expiry=Date.now()+30000;
 return {safeTxHash:hashTypedData(controlTypedData(plan)),signers:signers.map(item=>item.owner),singleSignatureRejected:true,expiresAt:expiry,maximumGasCostQms:formatEther(gas*gasPrice),transaction:{from:plan.deployer,to:plan.predictedAddresses.safe,chainId:'0x4c18',nonce:toHex(nonce),value:'0x0',data,gas:toHex(gas),gasPrice:toHex(gasPrice)}};
}
export async function verifyControlExecution(client,input,artifacts,evidence,hash){
 const plan=reconstructSafePlan(input,artifacts);controlDeploymentHashes(plan,evidence);ensure(/^0x[0-9a-fA-F]{64}$/.test(hash),'Invalid control transaction hash');
 ensure(await client.getChainId()===19480,'Wrong network');let tx,receipt;
 try{[tx,receipt]=await Promise.all([client.getTransaction({hash}),client.getTransactionReceipt({hash})]);}
 catch(error){
  if(!(error instanceof TransactionNotFoundError||error instanceof TransactionReceiptNotFoundError))throw error;
  if(error instanceof TransactionReceiptNotFoundError){
   const queued=await client.getTransaction({hash});
   if(queued.blockNumber===null&&same(queued.from,plan.deployer)&&same(queued.to,plan.predictedAddresses.safe)&&queued.value===0n){
    const [latest,pending]=await Promise.all(['latest','pending'].map(blockTag=>client.getTransactionCount({address:plan.deployer,blockTag})));
    if(latest===pending&&queued.nonce>pending)return {state:'nonce-gap',nextNonce:pending,queuedNonce:queued.nonce};
   }
  }
  return {state:'pending'};
 }
 ensure(same(tx.hash,hash)&&same(receipt.transactionHash,hash)&&same(tx.from,plan.deployer)&&same(receipt.from,plan.deployer)&&same(tx.to,plan.predictedAddresses.safe)&&same(receipt.to,plan.predictedAddresses.safe)&&tx.value===0n&&(tx.chainId===undefined||tx.chainId===19480),'Wrong control transaction');
 ensure(tx.blockNumber===receipt.blockNumber&&same(tx.blockHash,receipt.blockHash),'Inclusion mismatch');
 const canonical=await client.getBlock({blockNumber:receipt.blockNumber});ensure(same(canonical.hash,receipt.blockHash),'Control transaction reorged');
 const decoded=decodeFunctionData({abi:controlAbi,data:tx.input});ensure(decoded.functionName==='execTransaction','Wrong call');
 const packed=decoded.args[9];ensure(typeof packed==='string'&&packed.length===262,'Exactly two EOA signatures required');
 const signers=await recoverControlSigners(plan,['0x'+packed.slice(2,132),'0x'+packed.slice(132)]);
 ensure(same(tx.input,encodeFunctionData({abi:controlAbi,functionName:'execTransaction',args:args(plan,concat(signers.map(item=>item.signature)))})),'Test payload changed');
 if(receipt.status!=='success')return {state:'reverted'};
 const latest=await client.getBlock();ensure(latest.number>=receipt.blockNumber&&Math.abs(Math.floor(Date.now()/1000)-Number(latest.timestamp))<=120,'Stale block');
 const confirmations=latest.number-receipt.blockNumber+1n;if(confirmations<3n)return {state:'confirming',confirmations:Number(confirmations)};
 const state=await checkedState(client,plan,artifacts,evidence,1n);
 ensure(receipt.blockNumber<=state.blockNumber&&state.blockNumber-receipt.blockNumber+1n>=3n,'Insufficient confirmations');
 const safeTxHash=hashTypedData(controlTypedData(plan));let success=0;
 for(const log of receipt.logs){if(!same(log.address,plan.predictedAddresses.safe))continue;let event;try{event=decodeEventLog({abi:controlAbi,data:log.data,topics:log.topics});}catch{continue;}
  ensure(event.eventName!=='ExecutionFailure','Safe execution failed');if(event.eventName==='ExecutionSuccess'){ensure(same(event.args.txHash,safeTxHash)&&event.args.payment===0n,'Wrong Safe execution event');success++;}}
 ensure(success===1,'Successful Safe execution event missing');
 await rejectSingleSignature(client,plan,signers[0].signature,state.blockNumber);
 ensure(same((await client.getBlock({blockNumber:receipt.blockNumber})).hash,receipt.blockHash)&&same((await client.getBlock({blockNumber:state.blockNumber})).hash,state.verified.snapshot.blockHash),'Reorg during verification');
 return {state:'confirmed',schemaVersion:1,status:'safe-control-checks-passed',chainId:19480,safeAddress:plan.predictedAddresses.safe,owners:plan.owners,threshold:2,signersValidated:signers.map(item=>item.owner),safeTxHash,transactionHash:hash,blockNumber:receipt.blockNumber.toString(),blockHash:receipt.blockHash,safeNonce:'1',zeroValueTest:true,singleSignatureRejected:true,deploymentVerification:state.verified,checkedAt:new Date().toISOString(),limitations:{...state.verified.limitations,operationalSigningValidated:true,signerCustodyVerified:false,registryUpdated:false}};
}
