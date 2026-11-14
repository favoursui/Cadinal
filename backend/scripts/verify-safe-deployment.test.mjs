import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pad, zeroAddress } from 'viem';
import { buildSafePlan, loadSafeArtifacts } from './lib/safe-plan.mjs';
import { verifySafeDeployment } from './lib/verify-safe-deployment.mjs';

const artifacts = await loadSafeArtifacts();
const config = {
  chainId: 19480, deployer: '0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51',
  owners: [
    '0x3838043759e7036AfcAd3bA45Ad8b543dE6BbE51',
    '0xe696C651d61A8d62aABFE899bEa5D1Af193E01C6',
    '0x5Afa0Bc9F114E599f04f0141B3AD1199153EA1bb',
  ], threshold: 2, nonce: '7', saltNonce: '123',
};
const plan = buildSafePlan(config, artifacts);
const hashes = [1, 2, 3].map(number => `0x${String(number).repeat(64)}`);
const time = 1800000000000;
const sentinel = '0x0000000000000000000000000000000000000001';
const zeroWord = pad(zeroAddress, { size: 32 });
const guardSlot = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';
const fallbackSlot = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
const names = ['SafeL2', 'SafeProxyFactory', 'SafeProxy'];
const blockHash = number => `0x${BigInt(number).toString(16).padStart(64, '0')}`;

function client(overrides = {}) {
  return {
    getChainId: async () => 19480,
    getBlock: async ({ blockNumber = 14n } = {}) => ({ number: blockNumber, hash: blockHash(blockNumber), timestamp: BigInt(time / 1000) }),
    getTransaction: async ({ hash }) => {
      const index = hashes.indexOf(hash), step = plan.transactions[index];
      return {
        hash, chainId: 19480, from: plan.deployer, to: index < 2 ? null : plan.predictedAddresses.proxyFactory,
        nonce: 7 + index, value: 0n, input: step.transaction.data,
        blockNumber: 10n + BigInt(index), blockHash: blockHash(10n + BigInt(index)), transactionIndex: 0,
      };
    },
    getTransactionReceipt: async ({ hash }) => {
      const index = hashes.indexOf(hash);
      return {
        transactionHash: hash, from: plan.deployer, to: index < 2 ? null : plan.predictedAddresses.proxyFactory,
        status: 'success', contractAddress: index < 2 ? plan.transactions[index].predictedAddress : null,
        blockNumber: 10n + BigInt(index), blockHash: blockHash(10n + BigInt(index)), transactionIndex: 0,
      };
    },
    getCode: async ({ address, blockNumber }) => {
      assert.equal(blockNumber, 14n);
      const index = plan.transactions.findIndex(step => step.predictedAddress.toLowerCase() === address.toLowerCase());
      assert.notEqual(index, -1);
      return artifacts[names[index]].deployedBytecode;
    },
    readContract: async ({ address, functionName, args, blockNumber }) => {
      assert.equal(address, plan.predictedAddresses.safe); assert.equal(blockNumber, 14n);
      if (functionName === 'getModulesPaginated') assert.deepEqual(args, [sentinel, 1n]);
      return { VERSION: '1.4.1', getOwners: [...plan.owners], getThreshold: 2n, nonce: 0n, getModulesPaginated: [[], sentinel] }[functionName];
    },
    getStorageAt: async ({ address, slot, blockNumber }) => {
      assert.equal(address, plan.predictedAddresses.safe); assert.equal(blockNumber, 14n);
      if (slot === zeroWord) return pad(plan.predictedAddresses.singleton, { size: 32 });
      assert.ok(slot === guardSlot || slot === fallbackSlot);
      return zeroWord;
    },
    sendTransaction: async () => assert.fail('Verification must never broadcast'),
    writeContract: async () => assert.fail('Verification must never write'),
    ...overrides,
  };
}
const verify = (rpc = client(), candidate = plan, transactionHashes = hashes) => verifySafeDeployment(rpc, candidate, artifacts, transactionHashes, () => time);

test('verifies a pinned initialized 2-of-3 Safe without claiming audit, custody or operational readiness', async () => {
  const result = await verify();
  assert.equal(result.status, 'safe-deployment-checks-passed');
  assert.equal(result.safeAddress, plan.predictedAddresses.safe);
  assert.deepEqual(result.owners, plan.owners); assert.equal(result.threshold, 2);
  assert.deepEqual(result.evidence.map(item => item.step), ['singleton', 'proxy-factory', 'safe']);
  assert.equal(result.evidence.length, 3);
  assert.deepEqual(result.snapshot, { blockNumber: '14', blockHash: blockHash(14n) });
  for (const key of ['registryUpdated', 'auditComplete', 'operationalSigningValidated', 'signerCustodyVerified', 'mainnetApproved', 'finalized']) assert.equal(result.limitations[key], false);
});

test('reconstructs core plan fields and rejects tampering before consulting RPC', async () => {
  const unavailable = client({ getChainId: async () => assert.fail('No RPC for a modified plan') });
  for (const mutate of [
    candidate => { candidate.transactions[2].transaction.data = '0x'; },
    candidate => { candidate.initializer = '0x'; },
    candidate => { candidate.predictedAddresses.safe = config.deployer; },
    candidate => { candidate.version = '1.3.0'; },
    candidate => { candidate.runtimeCodeHashes = {}; },
    candidate => { candidate.constraints = {}; },
  ]) {
    const changed = structuredClone(plan); mutate(changed);
    await assert.rejects(verify(unavailable, changed), /plan differs/);
  }
});

test('requires exactly three distinct transaction hashes before consulting RPC', async () => {
  const unavailable = client({ getChainId: async () => assert.fail('No RPC for invalid hashes') });
  for (const values of [[], hashes.slice(0, 2), [...hashes, hashes[0]], [hashes[0], hashes[0], hashes[2]], [hashes[0], '0x1234', hashes[2]], [hashes[0], , hashes[2]]]) {
    await assert.rejects(verify(unavailable, plan, values), /three distinct/);
  }
});

test('rejects wrong chain, missing or stale snapshot, and insufficient confirmations', async () => {
  await assert.rejects(verify(client({ getChainId: async () => 1 })), /chain mismatch/);
  await assert.rejects(verify(client({ getBlock: async () => ({ number: null, hash: null }) })), /Missing snapshot/);
  for (const offset of [-121n, 16n]) await assert.rejects(verify(client({ getBlock: async () => ({ number: 14n, hash: blockHash(14n), timestamp: BigInt(time / 1000) + offset }) })), /Stale snapshot/);
  const base = client();
  await assert.rejects(verify(client({ getBlock: async args => args ? base.getBlock(args) : { number: 13n, hash: blockHash(13n), timestamp: BigInt(time / 1000) }, getCode: async ({ address }) => base.getCode({ address, blockNumber: 14n }) })), /confirmations/);
});

test('binds sender, nonce, input, zero value and optional chain ID for every transaction', async () => {
  const base = client();
  for (const index of [0, 1, 2]) {
    for (const patch of [{ from: zeroAddress }, { nonce: 99 }, { input: '0x00' }, { value: 1n }, { chainId: 1 }]) {
      await assert.rejects(verify(client({ getTransaction: async args => ({ ...await base.getTransaction(args), ...(args.hash === hashes[index] ? patch : {}) }) })), /does not match|chain mismatch/);
    }
  }
  assert.equal((await verify(client({ getTransaction: async args => { const value = await base.getTransaction(args); delete value.chainId; return value; } }))).status, 'safe-deployment-checks-passed');
});

test('rejects unsuccessful receipts, incorrect creation addresses and incorrect factory destinations', async () => {
  const base = client();
  for (const index of [0, 1, 2]) {
    await assert.rejects(verify(client({ getTransactionReceipt: async args => ({ ...await base.getTransactionReceipt(args), ...(args.hash === hashes[index] ? { status: 'reverted' } : {}) }) })), /receipt/);
    await assert.rejects(verify(client({ getTransactionReceipt: async args => ({ ...await base.getTransactionReceipt(args), ...(args.hash === hashes[index] ? { from: zeroAddress } : {}) }) })), /does not match/);
    await assert.rejects(verify(client({ getTransactionReceipt: async args => ({ ...await base.getTransactionReceipt(args), ...(args.hash === hashes[index] ? { contractAddress: config.deployer } : {}) }) })), /destination/);
    await assert.rejects(verify(client({ getTransaction: async args => ({ ...await base.getTransaction(args), ...(args.hash === hashes[index] ? { to: config.deployer } : {}) }) })), /destination/);
  }
});

test('requires consistent canonical inclusion and sequential deployment order', async () => {
  const base = client();
  await assert.rejects(verify(client({ getTransaction: async args => ({ ...await base.getTransaction(args), blockHash: blockHash(99n) }) })), /inclusion mismatch/);
  await assert.rejects(verify(client({ getTransactionReceipt: async args => ({ ...await base.getTransactionReceipt(args), transactionIndex: 1 }) })), /inclusion mismatch/);
  const changeOrder = value => value.blockNumber === 11n ? { ...value, blockNumber: 9n, blockHash: blockHash(9n) } : value;
  await assert.rejects(verify(client({ getTransaction: async args => changeOrder(await base.getTransaction(args)), getTransactionReceipt: async args => changeOrder(await base.getTransactionReceipt(args)) })), /out of order/);
  await assert.rejects(verify(client({ getBlock: async args => ({ ...await base.getBlock(args), ...(args?.blockNumber === 10n ? { hash: blockHash(99n) } : {}) }) })), /receipt reorged/);
});

test('accepts sequential deployments within one block and rejects reversed transaction indexes', async () => {
  const base = client();
  const withinBlock = (value, hash, reversed = false) => ({ ...value, blockNumber: 10n, blockHash: blockHash(10n), transactionIndex: reversed ? 2 - hashes.indexOf(hash) : hashes.indexOf(hash) });
  for (const reversed of [false, true]) {
    const rpc = client({
      getTransaction: async args => withinBlock(await base.getTransaction(args), args.hash, reversed),
      getTransactionReceipt: async args => withinBlock(await base.getTransactionReceipt(args), args.hash, reversed),
    });
    if (reversed) await assert.rejects(verify(rpc), /out of order/);
    else assert.equal((await verify(rpc)).evidence.length, 3);
  }
});

test('checks all three pinned runtimes before trusting Safe getters', async () => {
  const base = client();
  for (const step of plan.transactions) {
    for (const code of [undefined, '0x', '0x00']) {
      await assert.rejects(verify(client({ getCode: args => args.address === step.predictedAddress ? code : base.getCode(args), readContract: async () => assert.fail('No state reads after bad runtime') })), /runtime differs/);
    }
  }
});

test('rejects wrong version, owners, threshold, executed transactions and modules', async () => {
  const base = client();
  const cases = [
    ['VERSION', '1.3.0', /version/],
    ['getOwners', plan.owners.slice(0, 2), /owners/],
    ['getOwners', [plan.owners[0], plan.owners[0], plan.owners[2]], /owners/],
    ['getOwners', [...plan.owners].reverse(), /owners/],
    ['getThreshold', 1n, /threshold/], ['getThreshold', 3n, /threshold/],
    ['nonce', 1n, /Safe nonce differs/],
    ['getModulesPaginated', [[plan.deployer], sentinel], /modules/],
    ['getModulesPaginated', [[], plan.deployer], /modules/],
  ];
  for (const [name, value, message] of cases) await assert.rejects(verify(client({ readContract: args => args.functionName === name ? value : base.readContract(args) })), message);
});

test('requires the expected singleton pointer and zero guard/fallback storage', async () => {
  const base = client();
  for (const slot of [zeroWord, guardSlot, fallbackSlot]) {
    for (const value of [undefined, pad(config.deployer, { size: 32 })]) {
      await assert.rejects(verify(client({ getStorageAt: args => args.slot === slot ? value : base.getStorageAt(args) })), /pointer|guard and fallback/);
    }
  }
});

test('rechecks receipts and snapshot after state reads to catch mid-verification reorgs', async () => {
  const base = client();
  let reads = 0;
  await assert.rejects(verify(client({ getBlock: async args => ({ ...await base.getBlock(args), ...(++reads === 5 ? { hash: blockHash(99n) } : {}) }) })), /receipt reorged during verification/);
  reads = 0;
  await assert.rejects(verify(client({ getBlock: async args => ({ ...await base.getBlock(args), ...(++reads === 8 ? { hash: blockHash(99n) } : {}) }) })), /Snapshot reorged/);
});
