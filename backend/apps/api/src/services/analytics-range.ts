// QMS testnet limits eth_getLogs to 100 blocks, including both endpoints.
export function analyticsRangeEnd(from: bigint, head: bigint): bigint {
  const last = from + 99n;
  return head < last ? head : last;
}
