import { config } from 'dotenv';
import { ethers } from 'ethers';
import * as fs from 'fs';
import BigNumber from 'bignumber.js';

// ─── CPMM Math ───────────────────────────────────────────────────────────────
// NOTE: cppm uses a simplified fee model (fee applied after xOut).
// Uniswap V2 applies the fee to amountIn before adding to the reserve, so
// cppm is an approximation. computeBaseIn is derived from this same formula
// and finds a near-optimal (not exact) input. On-chain profit is validated by
// the smart contract, so this only affects how close to optimal we trade.

function cppm(
  baseIn: BigNumber,
  base: BigNumber,
  x: BigNumber,
  fee: BigNumber
): BigNumber {
  const xOut = x.minus(base.times(x).div(base.plus(baseIn)));
  return xOut.minus(xOut.times(fee));
}

function cppm3(
  baseIn: BigNumber,
  base0: BigNumber, x0: BigNumber, fee0: BigNumber,
  x1: BigNumber,   y1: BigNumber, fee1: BigNumber,
  y2: BigNumber,   base2: BigNumber, fee2: BigNumber
): BigNumber {
  const xOut = cppm(baseIn, base0, x0, fee0);
  const yOut = cppm(xOut, x1, y1, fee1);
  const baseOut = cppm(yOut, y2, base2, fee2);
  return baseOut.minus(baseIn);
}

function computeBaseIn(
  base0: BigNumber, x0: BigNumber, fee0: BigNumber,
  x1: BigNumber,   y1: BigNumber, fee1: BigNumber,
  y2: BigNumber,   base2: BigNumber, fee2: BigNumber
): { baseIn1: BigNumber; baseIn2: BigNumber } {
  const one = new BigNumber(1);

  const term1 = base0.times(x1).times(y2);

  const f = base0.times(base2).times(fee0).minus(base0.times(base2));
  const f1 = f.times(fee1);
  const f2 = f.minus(f1).times(fee2);
  const sqrtNumerator = f.minus(f1).minus(f2)
    .times(x0).times(x1).times(y1).times(y2)
    .negated();

  const sqrtPart = sqrtNumerator.sqrt();

  const denominator = fee0.minus(one)
    .times(fee1).minus(fee0).plus(one)
    .times(x0).times(y1)
    .minus(fee0.minus(one).times(x0).minus(x1).times(y2));

  const baseIn1 = term1.plus(sqrtPart).negated().div(denominator);
  const baseIn2 = term1.minus(sqrtPart).negated().div(denominator);

  return { baseIn1, baseIn2 };
}

// ─── Types ───────────────────────────────────────────────────────────────────

type Results = {
  queryLength: number[];
  profit: number[];
  start?: number;
  lastUpdate?: number;
  borrowAmount?: number;
  lastFailure: number;
  successfulTxs: number;
  failedTxs: number;
  failedQueries: number;
};

// ─── ABIs ────────────────────────────────────────────────────────────────────

const V2_PAIR_ABI = [
  'function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32)',
  'function token0() external view returns (address)',
  'function token1() external view returns (address)',
];

const ARB_BOT_ABI = [
  `function executeArb(
    address[3] pools,
    address[4] tokens,
    uint256[3] feeNumerators,
    uint256 amountIn,
    uint256 minProfit,
    address flashPool,
    bool flashToken0
  ) external`,
];

const MULTICALL3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
];

// ─── Config ──────────────────────────────────────────────────────────────────

config();

const requiredEnv = [
  'PRIVATE_KEY', 'RPC_URL',
  'ARB_CONTRACT', 'FLASH_POOL', 'FLASH_TOKEN0',
  'POOL_0', 'POOL_1', 'POOL_2',
  'MINIMUM_PROFIT', 'BORROW_AMOUNT',
];
for (const key of requiredEnv) {
  if (!process.env[key]) throw new Error(`Missing required env variable: ${key}`);
}

// Per-pool fees in basis points (default 30 = 0.30%).
// feeNumerator for the contract = 10000 - feeBps.
const poolFeeBps = [0, 1, 2].map(i =>
  parseInt(process.env[`POOL_${i}_FEE_BPS`] ?? '30')
);
const poolFees = poolFeeBps.map(bps => new BigNumber(bps).div(10000));
const poolFeeNumerators = poolFeeBps.map(bps => BigInt(10000 - bps));

// Flash pool fee tier in millionths (Uniswap V3 standard: 500, 3000, 10000).
const flashFeeTier = parseInt(process.env.FLASH_FEE_TIER ?? '3000');
const flashFeeMultiplier = new BigNumber(flashFeeTier).div(1_000_000);

const MULTICALL3 = process.env.MULTICALL3_ADDRESS ?? '0xcA11bde05977b3631167028862bE2a173976CA11';

const provider = new ethers.JsonRpcProvider(process.env.RPC_URL!);
const wallet   = new ethers.Wallet(process.env.PRIVATE_KEY!, provider);
const arbBot   = new ethers.Contract(process.env.ARB_CONTRACT!, ARB_BOT_ABI, wallet);
const multicall = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, provider);
const pairIface = new ethers.Interface(V2_PAIR_ABI);

// ─── Helpers ─────────────────────────────────────────────────────────────────

const getCentralTime = (date: Date): string =>
  date.toLocaleString('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2');

const logger = {
  error: (msg: string, time: Date, err?: any) =>
    console.error(`[${getCentralTime(time)} ERROR] ${msg}`, err ?? ''),
  info:  (msg: string, time: Date) =>
    console.log(`[${getCentralTime(time)} INFO] ${msg}`),
};

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  if (!fs.existsSync('./results.txt')) {
    const initial: Results = {
      queryLength: [], profit: [],
      successfulTxs: 0, failedTxs: 0, failedQueries: 0, lastFailure: 0,
    };
    fs.writeFileSync('./results.txt', JSON.stringify(initial));
  }

  const results: Results = JSON.parse(fs.readFileSync('./results.txt', 'utf-8'));
  const now = new Date();

  // ── Periodic stats log (every 2 hours) ────────────────────────────────────
  if (results.start === undefined || now.getTime() - (results.lastUpdate ?? 0) > 3_600_000 * 2) {
    if (results.start === undefined) results.start = now.getTime();
    if (!results.queryLength) results.queryLength = [];
    const avgQ = results.queryLength.reduce((a, b) => a + b, 0) / (results.queryLength.length || 1);
    const avgP = results.profit.reduce((a, b) => a + b, 0) / (results.profit.length || 1);
    results.lastUpdate = now.getTime();
    logger.info(
      `Bot running for ${Math.floor((now.getTime() - results.start) / 3_600_000)} hours` +
      `  Successful: ${results.successfulTxs}` +
      `  Failed: ${results.failedTxs}` +
      `  Queries Failed: ${results.failedQueries}` +
      `  Average Query Length: ${avgQ.toFixed(3)}` +
      `  Profit: ${avgP.toFixed(5)}`,
      now,
    );
    results.failedQueries = 0;
  }

  // ── Failure cooldown (30 min) ──────────────────────────────────────────────
  if (now.getTime() - results.lastFailure < 1_800_000) {
    fs.writeFileSync('./results.txt', JSON.stringify(results, null, 2));
    return;
  }

  // ── Batch query pool state via Multicall3 ─────────────────────────────────
  const poolAddrs = [
    process.env.POOL_0!,
    process.env.POOL_1!,
    process.env.POOL_2!,
  ];

  const calls = poolAddrs.flatMap(addr => [
    { target: addr, allowFailure: false, callData: pairIface.encodeFunctionData('token0') },
    { target: addr, allowFailure: false, callData: pairIface.encodeFunctionData('token1') },
    { target: addr, allowFailure: false, callData: pairIface.encodeFunctionData('getReserves') },
  ]);

  const beforeQuery = Date.now();
  let mcResults: { success: boolean; returnData: string }[];
  try {
    mcResults = await multicall.aggregate3(calls);
  } catch (e: any) {
    results.failedQueries += 1;
    fs.writeFileSync('./results.txt', JSON.stringify(results, null, 2));
    logger.error('Multicall query failed', now, e?.message);
    return;
  }
  results.queryLength.push((Date.now() - beforeQuery) / 1000);
  if (results.queryLength.length > 100) results.queryLength.shift();

  // Decode: [token0, token1, reserves] × 3 pools
  const pools = poolAddrs.map((_, i) => {
    const b = i * 3;
    const token0 = (pairIface.decodeFunctionResult('token0',    mcResults[b].returnData)[0] as string).toLowerCase();
    const token1 = (pairIface.decodeFunctionResult('token1',    mcResults[b + 1].returnData)[0] as string).toLowerCase();
    const [r0, r1] = pairIface.decodeFunctionResult('getReserves', mcResults[b + 2].returnData);
    return {
      token0,
      token1,
      reserve0: new BigNumber(r0.toString()),
      reserve1: new BigNumber(r1.toString()),
    };
  });
  const [pool0, pool1, pool2] = pools;

  // ── Determine token ordering ───────────────────────────────────────────────
  // Base token: the token that appears in both pool0 and pool2.
  // Route dir0: base -[pool0]-> mid0 -[pool1]-> mid1 -[pool2]-> base
  // Route dir1: base -[pool2]-> mid1 -[pool1]-> mid0 -[pool0]-> base
  const pool2TokenSet = new Set([pool2.token0, pool2.token1]);
  const baseTokenAddr = [pool0.token0, pool0.token1].find(t => pool2TokenSet.has(t));
  if (!baseTokenAddr) {
    logger.error('No common base token found between pool0 and pool2 — check POOL_* config', now);
    fs.writeFileSync('./results.txt', JSON.stringify(results, null, 2));
    return;
  }

  // pool0 reserves
  const base0InPool0IsToken0 = pool0.token0 === baseTokenAddr;
  const base0  = base0InPool0IsToken0 ? pool0.reserve0 : pool0.reserve1;
  const x0     = base0InPool0IsToken0 ? pool0.reserve1 : pool0.reserve0;
  const mid0Addr = base0InPool0IsToken0 ? pool0.token1 : pool0.token0;

  // pool1 reserves (mid0 → mid1)
  const mid0InPool1IsToken0 = pool1.token0 === mid0Addr;
  const x1     = mid0InPool1IsToken0 ? pool1.reserve0 : pool1.reserve1;
  const y1     = mid0InPool1IsToken0 ? pool1.reserve1 : pool1.reserve0;
  const mid1Addr = mid0InPool1IsToken0 ? pool1.token1 : pool1.token0;

  // pool2 reserves (mid1 → base)
  const baseInPool2IsToken0 = pool2.token0 === baseTokenAddr;
  const base2  = baseInPool2IsToken0 ? pool2.reserve0 : pool2.reserve1;
  const y2     = baseInPool2IsToken0 ? pool2.reserve1 : pool2.reserve0;

  const [fee0, fee1, fee2] = poolFees;

  // ── Optimal input (closed-form approximation) ─────────────────────────────
  const borrowAmount = new BigNumber(process.env.BORROW_AMOUNT!);

  const dir0Input = BigNumber.max(1,
    computeBaseIn(base0, x0, fee0, x1, y1, fee1, y2, base2, fee2).baseIn2
  );
  const dir1Input = BigNumber.max(1,
    computeBaseIn(base2, y2, fee2, y1, x1, fee1, x0, base0, fee0).baseIn2
  );

  const dir0InputCapped = BigNumber.min(borrowAmount, dir0Input);
  const dir1InputCapped = BigNumber.min(borrowAmount, dir1Input);

  // Subtract flash loan fee from raw swap profit
  const dir0SwapProfit = cppm3(dir0InputCapped, base0, x0, fee0, x1, y1, fee1, y2, base2, fee2);
  const dir1SwapProfit = cppm3(dir1InputCapped, base2, y2, fee2, y1, x1, fee1, x0, base0, fee0);

  const dir0Profit = dir0SwapProfit.minus(dir0InputCapped.times(flashFeeMultiplier));
  const dir1Profit = dir1SwapProfit.minus(dir1InputCapped.times(flashFeeMultiplier));

  let profit: BigNumber;
  let input: BigNumber;
  let arbPools: string[];
  let arbTokens: string[];

  if (dir0Profit.gt(dir1Profit)) {
    profit    = dir0Profit;
    input     = dir0InputCapped;
    arbPools  = poolAddrs;                              // pool0 → pool1 → pool2
    arbTokens = [baseTokenAddr, mid0Addr, mid1Addr, baseTokenAddr];
  } else {
    profit    = dir1Profit;
    input     = dir1InputCapped;
    arbPools  = [poolAddrs[2], poolAddrs[1], poolAddrs[0]]; // pool2 → pool1 → pool0
    arbTokens = [baseTokenAddr, mid1Addr, mid0Addr, baseTokenAddr];
  }

  results.profit.push(profit.toNumber());
  if (results.profit.length > 100) results.profit.shift();

  console.log(`Profit: ${profit.toFixed(0)} | Input: ${input.toFixed(0)}`);

  if (profit.lt(process.env.MINIMUM_PROFIT!)) {
    fs.writeFileSync('./results.txt', JSON.stringify(results, null, 2));
    return;
  }

  // ── Execute ───────────────────────────────────────────────────────────────
  // Determine which token slot the flash pool uses for baseTokenAddr.
  const flashToken0 = process.env.FLASH_TOKEN0!.toLowerCase() === 'true';

  try {
    const tx = await arbBot.executeArb(
      arbPools,
      arbTokens,
      poolFeeNumerators,
      BigInt(input.toFixed(0)),
      BigInt(process.env.MINIMUM_PROFIT!),
      process.env.FLASH_POOL!,
      flashToken0,
      { gasLimit: 600_000n },
    );

    fs.appendFile('../transactions.txt',
      `${now.getTime()},${tx.hash},dexArb\n`,
      (err) => { if (err) logger.error('Failed to append tx hash', now, err); }
    );

    const receipt = await tx.wait();
    if (receipt?.status === 1) {
      logger.info(`ATTEMPT SUCCESSFUL - ${tx.hash} - Profit: ${profit.toFixed(0)}`, now);
      results.successfulTxs += 1;
    } else {
      logger.info(`ATTEMPT FAILED - ${tx.hash}`, now);
      results.failedTxs += 1;
      results.lastFailure = now.getTime();
    }
  } catch (e: any) {
    logger.error(`TX ERROR - ${e?.message}`, now);
    results.failedTxs += 1;
    results.lastFailure = now.getTime();
  }

  fs.writeFileSync('./results.txt', JSON.stringify(results, null, 2));
}

main().catch((error: any) => { logger.error(error?.message, new Date()); });
