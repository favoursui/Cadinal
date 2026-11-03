import { readNetworkConfig } from './network.js';

/** Construct public explorer links from the same environment-backed network config. */
export function createExplorerLinks() {
  const { explorerUrl } = readNetworkConfig();
  return {
    baseUrl: explorerUrl,
    transaction(hash: string) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('INVALID_TRANSACTION_HASH');
      return `${explorerUrl}/tx/${hash}`;
    },
    token(address: string) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('INVALID_TOKEN_ADDRESS');
      return `${explorerUrl}/token/${address}`;
    },
  };
}
