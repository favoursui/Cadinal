import { readFileSync } from 'node:fs';
import { concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getContractAddress, isAddress, keccak256, parseAbi, zeroAddress } from 'viem';

export const SAFE_PACKAGE = {
  name: '@safe-global/safe-contracts', version: '1.4.1-2',
  gitHead: 'aa14911666deb13cdbbe37c37253a55918525437',
  url: 'https://registry.npmjs.org/@safe-global/safe-contracts/-/safe-contracts-1.4.1-2.tgz',
  integrity: 'sha512-UFiqZOamt1lDbyQ16lpzBE8mDdzfnQ3OBftll1erLlwIrdfmhePicQqfLquvyXA8AlqPWQ3ktz1DzpC9UcN+JQ==',
};
export const SAFE_HASHES = {
  SafeL2: { creation: '0x3555bd3ee95b1c6605c602740d71efaf200068e0395ccd701ac82ab8e42307bd', runtime: '0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff' },
  SafeProxyFactory: { creation: '0x596f87ec561ad5ea1c13253af5c91247a713253499b74a5d594537cae42eaaa9', runtime: '0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317' },
  SafeProxy: { creation: '0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f', runtime: '0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c' },
};
export const SAFE_ABI = parseAbi([
  'function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)',
  'function createChainSpecificProxyWithNonce(address singleton,bytes initializer,uint256 saltNonce) returns (address proxy)',
]);
const sentinel = '0x0000000000000000000000000000000000000001';
function requireValue(condition, message) { if (!condition) throw new Error(message); }
export function validateSafeOwners(config) {
  requireValue(config && Object.keys(config).sort().join(',') === 'chainId,deployer,owners,threshold', 'Expected only chainId, deployer, owners and threshold');
  requireValue(config.chainId === 19480 && config.threshold === 2 && Array.isArray(config.owners) && config.owners.length === 3, 'Only QMS testnet 2-of-3 Safe configuration is supported');
  const normalize = value => { requireValue(typeof value === 'string' && isAddress(value), 'Invalid public address'); const address = getAddress(value); requireValue(address !== zeroAddress && address !== sentinel, 'Invalid owner/deployer address'); return address; };
  const deployer = normalize(config.deployer), owners = config.owners.map(normalize);
  requireValue(new Set(owners).size === 3 && owners.includes(deployer), 'Owners must be distinct and include the deployer');
  return {chainId:19480, deployer, owners, threshold:2};
}
export function verifySafeArtifacts(artifacts) {
  for (const [name, hashes] of Object.entries(SAFE_HASHES)) {
    const artifact = artifacts?.[name];
    requireValue(artifact && /^0x[0-9a-f]+$/i.test(artifact.bytecode) && /^0x[0-9a-f]+$/i.test(artifact.deployedBytecode), `Missing artifact: ${name}`);
    requireValue(keccak256(artifact.bytecode) === hashes.creation && keccak256(artifact.deployedBytecode) === hashes.runtime, `Unreviewed Safe artifact: ${name}`);
  }
  return artifacts;
}
export function loadSafeArtifacts() {
  const artifacts = JSON.parse(readFileSync(new URL('../../contracts/artifacts/safe-1.4.1.json', import.meta.url), 'utf8'));
  requireValue(artifacts.package?.name === SAFE_PACKAGE.name && artifacts.package?.version === SAFE_PACKAGE.version && artifacts.package?.integrity === SAFE_PACKAGE.integrity, 'Safe package provenance mismatch');
  return verifySafeArtifacts(artifacts);
}
function decimal(value, max, name) {
  requireValue(typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) <= max, `Invalid ${name}`);
  return BigInt(value);
}
export function buildSafePlan(config, artifacts = loadSafeArtifacts()) {
  requireValue(config && Object.keys(config).sort().join(',') === 'chainId,deployer,nonce,owners,saltNonce,threshold', 'Unexpected Safe plan configuration');
  const {chainId, deployer, owners, threshold} = validateSafeOwners({chainId:config.chainId, deployer:config.deployer, owners:config.owners, threshold:config.threshold});
  const nonce = decimal(config.nonce, BigInt(Number.MAX_SAFE_INTEGER)-2n, 'nonce');
  const saltNonce = decimal(config.saltNonce, 2n**256n-1n, 'salt nonce');
  verifySafeArtifacts(artifacts);
  const singleton = getContractAddress({from:deployer, nonce});
  const proxyFactory = getContractAddress({from:deployer, nonce:nonce+1n});
  const initializer = encodeFunctionData({abi:SAFE_ABI, functionName:'setup', args:[owners,2n,zeroAddress,'0x',zeroAddress,zeroAddress,0n,zeroAddress]});
  const proxyBytecode = concat([artifacts.SafeProxy.bytecode, encodeAbiParameters([{type:'address'}],[singleton])]);
  const salt = keccak256(encodePacked(['bytes32','uint256','uint256'],[keccak256(initializer),saltNonce,BigInt(chainId)]));
  const safe = getContractAddress({opcode:'CREATE2',from:proxyFactory,salt,bytecode:proxyBytecode});
  requireValue(!owners.some(owner => [singleton,proxyFactory,safe].includes(owner)), 'Owner collides with planned contract');
  const transaction = (offset,data,to) => ({chainId,from:deployer,nonce:(nonce+BigInt(offset)).toString(),value:'0',data,...(to?{to}:{})});
  return {
    schemaVersion:1,status:'unsigned-safe-plan',chainId,version:'1.4.1',variant:'SafeL2',deployer,owners,threshold,nonce:nonce.toString(),saltNonce:saltNonce.toString(),initializer,
    predictedAddresses:{singleton,proxyFactory,safe},
    creationCodeHashes:Object.fromEntries(Object.entries(SAFE_HASHES).map(([name,value])=>[name,value.creation])),
    runtimeCodeHashes:Object.fromEntries(Object.entries(SAFE_HASHES).map(([name,value])=>[name,value.runtime])),
    transactions:[
      {step:'singleton',predictedAddress:singleton,transaction:transaction(0,artifacts.SafeL2.bytecode)},
      {step:'proxy-factory',predictedAddress:proxyFactory,transaction:transaction(1,artifacts.SafeProxyFactory.bytecode)},
      {step:'safe',predictedAddress:safe,transaction:transaction(2,encodeFunctionData({abi:SAFE_ABI,functionName:'createChainSpecificProxyWithNonce',args:[singleton,initializer,saltNonce]}),proxyFactory)},
    ],
    constraints:{mainnetSupported:false,broadcast:false,requiresSequentialNonces:true,atomicSetup:true,customDeployment:true,modules:false,guard:false,fallbackHandler:false,setupPayment:false,sourceVerificationComplete:false,ownerCustodyVerified:false,signingWorkflowVerified:false,feeAuthorityActivated:false},
  };
}
