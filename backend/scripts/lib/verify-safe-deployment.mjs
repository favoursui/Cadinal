import { isDeepStrictEqual } from 'node:util';
import { keccak256, pad, parseAbi, zeroAddress } from 'viem';
import { buildSafePlan } from './safe-plan.mjs';

const abi = parseAbi([
  'function VERSION() view returns (string)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  'function getModulesPaginated(address start,uint256 pageSize) view returns (address[] array,address next)',
]);
const sentinel = '0x0000000000000000000000000000000000000001';
const zeroSlot = `0x${'0'.repeat(64)}`;
const guardSlot = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';
const fallbackSlot = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
const names = ['SafeL2', 'SafeProxyFactory', 'SafeProxy'];
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const hashValue = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };

/** Read-only, initial-state verification. Does not activate a registry or certify signer custody. */
export async function verifySafeDeployment(client, plan, artifacts, hashes, now = Date.now, expectedNonce = 0n) {
  requireValue(expectedNonce === 0n || expectedNonce === 1n, 'Unsupported Safe state check');
  const expected = buildSafePlan({
    chainId: plan.chainId, deployer: plan.deployer, owners: plan.owners,
    threshold: plan.threshold, nonce: plan.nonce, saltNonce: plan.saltNonce,
  }, artifacts);
  for (const key of Object.keys(expected)) {
    requireValue(isDeepStrictEqual(plan[key], expected[key]), `Safe plan differs from pinned reconstruction: ${key}`);
  }
  requireValue(Array.isArray(hashes) && hashes.length === 3 && [0, 1, 2].every(index => hashValue(hashes[index])) && new Set(hashes.map(hash => hash.toLowerCase())).size === 3,
    'Provide three distinct Safe deployment transaction hashes');
  requireValue(await client.getChainId() === 19480, 'RPC chain mismatch');
  const snapshot = await client.getBlock();
  requireValue(typeof snapshot.number === 'bigint' && snapshot.number >= 0n && hashValue(snapshot.hash) && typeof snapshot.timestamp === 'bigint', 'Missing snapshot');
  const age = BigInt(Math.floor(now() / 1000)) - snapshot.timestamp;
  requireValue(age >= -15n && age <= 120n, 'Stale snapshot');
  const blockNumber = snapshot.number;
  const evidence = [];

  for (const [index, step] of expected.transactions.entries()) {
    const hash = hashes[index];
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash }), client.getTransactionReceipt({ hash }),
    ]);
    requireValue(same(tx.hash, hash) && same(receipt.transactionHash, hash) && receipt.status === 'success', 'Invalid Safe deployment receipt');
    requireValue((tx.chainId === undefined || tx.chainId === 19480) && (receipt.chainId === undefined || receipt.chainId === 19480), 'Deployment transaction chain mismatch');
    requireValue(same(tx.from, expected.deployer) && same(receipt.from, expected.deployer) && BigInt(tx.nonce) === BigInt(step.transaction.nonce) && tx.value === 0n && same(tx.input, step.transaction.data),
      'Safe deployment transaction does not match plan');
    if (index < 2) {
      requireValue(tx.to === null && receipt.to === null && same(receipt.contractAddress, step.predictedAddress), 'Invalid Safe creation destination');
    } else {
      requireValue(same(tx.to, expected.predictedAddresses.proxyFactory) && same(receipt.to, expected.predictedAddresses.proxyFactory) && receipt.contractAddress === null,
        'Invalid Safe factory call destination');
    }
    requireValue(typeof receipt.blockNumber === 'bigint' && receipt.blockNumber >= 0n && receipt.blockNumber === tx.blockNumber && hashValue(receipt.blockHash) && same(tx.blockHash, receipt.blockHash)
      && Number.isSafeInteger(receipt.transactionIndex) && receipt.transactionIndex >= 0
      && (tx.transactionIndex === undefined || tx.transactionIndex === receipt.transactionIndex), 'Safe deployment inclusion mismatch');
    requireValue(receipt.blockNumber <= blockNumber && blockNumber - receipt.blockNumber + 1n >= 3n, 'Safe deployment needs at least three confirmations');
    if (index > 0) {
      const previous = evidence[index - 1];
      requireValue(receipt.blockNumber > BigInt(previous.blockNumber) || (receipt.blockNumber === BigInt(previous.blockNumber) && receipt.transactionIndex > previous.transactionIndex),
        'Safe deployment transactions are out of order');
    }
    requireValue(same((await client.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash), 'Safe deployment receipt reorged');
    const code = await client.getCode({ address: step.predictedAddress, blockNumber });
    requireValue(typeof code === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(code) && same(code, artifacts[names[index]].deployedBytecode), 'Safe deployed runtime differs from pinned artifact');
    evidence.push({
      step: step.step, address: step.predictedAddress, transactionHash: hash,
      blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash,
      transactionIndex: receipt.transactionIndex, runtimeCodeHash: keccak256(code),
    });
  }

  const safeAddress = expected.predictedAddresses.safe;
  const read = (functionName, args) => client.readContract({ address: safeAddress, abi, functionName, ...(args ? { args } : {}), blockNumber });
  const storage = slot => client.getStorageAt({ address: safeAddress, slot, blockNumber });
  const [version, owners, threshold, nonce, modules, singleton, guard, fallback] = await Promise.all([
    read('VERSION'), read('getOwners'), read('getThreshold'), read('nonce'),
    read('getModulesPaginated', [sentinel, 1n]), storage(zeroSlot), storage(guardSlot), storage(fallbackSlot),
  ]);
  requireValue(version === expected.version, 'Safe version differs from plan');
  requireValue(Array.isArray(owners) && owners.length === expected.owners.length && owners.every((owner, index) => same(owner, expected.owners[index])), 'Safe owners differ from plan');
  requireValue(threshold === 2n && threshold === BigInt(expected.threshold), 'Safe threshold differs from plan');
  requireValue(nonce === expectedNonce, 'Safe nonce differs from the required test state');
  requireValue(Array.isArray(modules) && modules.length === 2 && Array.isArray(modules[0]) && modules[0].length === 0 && same(modules[1], sentinel), 'Safe modules must be empty');
  requireValue(same(singleton, pad(expected.predictedAddresses.singleton, { size: 32 })), 'Safe singleton pointer differs from plan');
  requireValue(same(guard, pad(zeroAddress, { size: 32 })) && same(fallback, pad(zeroAddress, { size: 32 })), 'Safe guard and fallback handler must be unset');

  // Check inclusion again after all bytecode and state reads to detect a reorg during verification.
  for (const deployment of evidence) {
    requireValue(same((await client.getBlock({ blockNumber: BigInt(deployment.blockNumber) })).hash, deployment.blockHash), 'Safe deployment receipt reorged during verification');
  }
  requireValue(same((await client.getBlock({ blockNumber })).hash, snapshot.hash), 'Snapshot reorged during verification');
  return {
    schemaVersion: 1, chainId: 19480, status: 'safe-deployment-checks-passed',
    version: expected.version, variant: expected.variant, safeNonce: nonce.toString(), safeAddress, owners: [...expected.owners], threshold: expected.threshold,
    snapshot: { blockNumber: blockNumber.toString(), blockHash: snapshot.hash }, evidence,
    checkedAt: new Date(now()).toISOString(),
    limitations: {
      finalized: false, sourceVerificationComplete: false, auditComplete: false,
      signerCustodyVerified: false, operationalSigningValidated: false, mainnetApproved: false, registryUpdated: false,
    },
  };
}
