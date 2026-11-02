import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readNetworkConfig, verifyConfiguredChain } from '../src/config/network.js';

test('network configuration defaults to supported testnet and accepts an RPC override', () => {
  assert.deepEqual(readNetworkConfig({}), { chainId: 19480, rpcUrl: 'https://rpc.testnet.qms.finance', explorerUrl: 'https://testnet.qmsscan.io' });
  assert.equal(readNetworkConfig({ QMS_RPC_URL: 'https://provider.example/private-key', QMS_CHAIN_ID: '19480' }).rpcUrl, 'https://provider.example/private-key');
  assert.equal(readNetworkConfig({ QMS_RPC_URL: 'http://127.0.0.1:8545' }).chainId, 19480);
});

test('network configuration rejects unsupported chains and unsafe URLs without exposing values', () => {
  for (const chain of ['1', '', '19480.0']) {
    assert.throws(() => readNetworkConfig({ QMS_CHAIN_ID: chain }), { message: 'UNSUPPORTED_CHAIN_ID' });
  }
  for (const rpc of ['', 'not-a-url', 'http://provider.example/key', 'https://user:secret@provider.example', 'https://provider.example/#secret']) {
    assert.throws(() => readNetworkConfig({ QMS_RPC_URL: rpc }), { message: 'INVALID_QMS_RPC_URL' });
  }
});

test('RPC handshake rejects chain mismatches and sanitizes provider failures', async () => {
  await verifyConfiguredChain({ getChainId: async () => 19480 }, 19480);
  await assert.rejects(verifyConfiguredChain({ getChainId: async () => 1 }, 19480), { message: 'RPC_CHAIN_MISMATCH' });
  await assert.rejects(verifyConfiguredChain({ getChainId: async () => { throw new Error('private provider credentials'); } }, 19480), { message: 'RPC_CONNECTION_FAILED' });
});

test('explorer configuration accepts HTTPS overrides and rejects unsafe URLs', () => {
  assert.equal(readNetworkConfig({ QMS_EXPLORER_URL: 'https://explorer.example/' }).explorerUrl, 'https://explorer.example');
  for (const explorer of ['', 'javascript:alert(1)', 'http://explorer.example', 'https://user:secret@explorer.example', 'https://explorer.example?key=secret', 'https://explorer.example/#fragment']) {
    assert.throws(() => readNetworkConfig({ QMS_EXPLORER_URL: explorer }), { message: 'INVALID_QMS_EXPLORER_URL' });
  }
});
