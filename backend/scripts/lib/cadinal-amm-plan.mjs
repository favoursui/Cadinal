import { encodeDeployData, getAddress, getContractAddress, isAddress, keccak256, parseAbi, zeroAddress } from 'viem';

const hashes = {
  CadinalFactory: '0x566e6f79feff965ccd79d2c78a9268ce4ba0e60724b16d3823115fe12653e674',
  CadinalPair: '0x9d7938a3aed9a1642df3b442c382c35b761823ae9a6a85362f94540c7e040ecf',
  CadinalRouter: '0x9c7b50be0e94c98a1767f7e31d372ee708220b7bc33abf9672daa31b5fee7fb3',
};
const factoryAbi = parseAbi(['constructor(address feeToSetter)']);
const routerAbi = parseAbi(['constructor(address factory,address wrappedNative)']);
export function validateDeploymentConfig(config) {
  if (!config || Object.keys(config).sort().join(',') !== 'chainId,deployer,feeAuthority,nonce' || config.chainId !== 19480) throw new Error('Expected testnet chain 19480 and only deployer, feeAuthority, nonce fields');
  for (const field of ['deployer','feeAuthority']) {
    if (typeof config[field] !== 'string' || !isAddress(config[field]) || getAddress(config[field]) === zeroAddress) throw new Error(`Invalid ${field} public address`);
  }
  if (getAddress(config.deployer) === getAddress(config.feeAuthority)) throw new Error('Use a separate reviewed fee authority');
  if (typeof config.nonce !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(config.nonce) || BigInt(config.nonce) > BigInt(Number.MAX_SAFE_INTEGER)-1n) throw new Error('Nonce must leave room for two contract creations');
  return {...config,deployer:getAddress(config.deployer),feeAuthority:getAddress(config.feeAuthority)};
}
export function buildDeploymentPlan(input, artifacts, wrappedNative) {
  const config = validateDeploymentConfig(input);
  if (!isAddress(wrappedNative) || getAddress(wrappedNative) === zeroAddress) throw new Error('Invalid wrapped-native address');
  for (const [name, hash] of Object.entries(hashes)) if (!artifacts[name] || keccak256(artifacts[name]) !== hash) throw new Error(`Unreviewed artifact: ${name}`);
  const nonce=BigInt(config.nonce);
  const factory=getContractAddress({from:config.deployer,nonce});
  const router=getContractAddress({from:config.deployer,nonce:nonce+1n});
  const transaction=(n,data)=>({chainId:19480,from:config.deployer,nonce:n.toString(),value:'0',data});
  return {
    schemaVersion:1,network:'qms-testnet',chainId:19480,status:'unsigned-plan',contractFamily:'cadinal-amm-v1',deployer:config.deployer,
    feeAuthority:config.feeAuthority,initialFeeRecipient:zeroAddress,wrappedNative:getAddress(wrappedNative),
    predictedAddresses:{factory,router},creationCodeHashes:{...hashes},
    transactions:[
      {step:'factory',predictedAddress:factory,constructorArguments:[config.feeAuthority],transaction:transaction(nonce,encodeDeployData({abi:factoryAbi,bytecode:artifacts.CadinalFactory,args:[config.feeAuthority]}))},
      {step:'router',predictedAddress:router,constructorArguments:[factory,getAddress(wrappedNative)],transaction:transaction(nonce+1n,encodeDeployData({abi:routerAbi,bytecode:artifacts.CadinalRouter,args:[factory,getAddress(wrappedNative)]}))},
    ],
    constraints:{mainnetSupported:false,broadcast:false,seedLiquidity:false,requiresSequentialNonces:true,sourceVerificationComplete:false,feeAuthorityReviewComplete:false},
  };
}
