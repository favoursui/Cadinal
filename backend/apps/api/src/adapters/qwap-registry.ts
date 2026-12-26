import { readNetworkConfig } from '../config/network.js';

// Observed runtime hashes, not an audit or authorization to spend tokens.
// Evidence and provenance: docs/qwap-integration.md.
export const QWAP = {
  get rpcUrl() { return readNetworkConfig().rpcUrl; },
  get explorerUrl() { return readNetworkConfig().explorerUrl; },
  router: '0x59Ca63b6C1e0B42377edB27d93AA9c1a211f1cb1',
  factory: '0x2654735749D263ae355565a448d75c7D4184646b',
  routerHash: '0xf59ebf52e2f2f6dfa03b702a6a1c18f2da5f189aabdab535508bcd185ab7cccf',
  factoryHash: '0x224c23047e89f999c9f99c70c9646c999756adae084f95f8f9767bdf7f1e1f5d',
  tokens: [
    {
      address: '0x9AA510295aC664A3d5A3182a3eFe959DE2B12c34',
      symbol: 'WQMS',
      decimals: 18,
      codeHash: '0x202001f48dc337a326d9a0a92e6e610a4f965257b38bf6e6edcd84aa9706c4e6',
    },
    {
      address: '0xDd4D61DF875cc613E1372c78827a5F4C2741bf11',
      symbol: 'USDC',
      decimals: 6,
      codeHash: '0xe99aaea4db88aa9d18971c706ee57aa91099d04dcb126f16f3ca9f8a96fc44b5',
    },
    {
      address: '0x43D7c8434A5290a32C8725224870ad6f85132a31',
      symbol: 'WETH',
      decimals: 18,
      codeHash: '0xf65bf38c6b28cc34a99a88a4a62763c6811aa0750e99d6eb829e79cf913dc830',
    },
    {
      address: '0x5eBfE302200a5b22E182a5C0D10444Fe44b2A678',
      symbol: 'WBTC',
      decimals: 8,
      codeHash: '0xf059c9f7db9f0f1556ae43cac1ce28ca45ba07170e0fad052a0d3b5253ff8c03',
    },
    {
      address: '0x5D1386fC130143F92511bC2D18124D3E414ed429',
      symbol: 'USDT',
      decimals: 6,
      codeHash: '0x4a6af5d3e4f58b8b52a8f60157fcc64440c0b4856b89d195b60190a768dffe15',
    },
  ],
} as const;
