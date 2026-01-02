import axios from 'axios';
import { ENV } from '../config/env';
import { calculateOrderSize, getTradeMultiplier } from '../config/copyStrategy';

// Simple console colors without chalk
const colors = {
    cyan: (text: string) => `\x1b[36m${text}\x1b[0m`,
    green: (text: string) => `\x1b[32m${text}\x1b[0m`,
    red: (text: string) => `\x1b[31m${text}\x1b[0m`,
    yellow: (text: string) => `\x1b[33m${text}\x1b[0m`,
    blue: (text: string) => `\x1b[34m${text}\x1b[0m`,
    gray: (text: string) => `\x1b[90m${text}\x1b[0m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
};

interface Trade {
    id: string;
    timestamp: number;
    market: string;
    asset: string;
    side: 'BUY' | 'SELL';
    price: number;
    usdcSize: number;
    size: number;
    outcome: string;
}

interface Position {
    conditionId: string;
    market: string;
    outcome: string;
    outcomeIndex: number;
    asset: string;
    size: number;
    cost: number;
    avgEntryPrice: number;
    currentValue: number;
    realizedPnl: number;
    unrealizedPnl: number;
}

interface SimulationResult {
    id: string;
    name: string;
    logic: string;
    timestamp: number;
    traderAddress: string;
    startingCapital: number;
    currentCapital: number;
    totalTrades: number;
    copiedTrades: number;
    skippedTrades: number;
    totalInvested: number;
    currentValue: number;
    realizedPnl: number;
    unrealizedPnl: number;
    totalPnl: number;
    roi: number;
    positions: SimulatedPosition[];
}

interface SimulatedPosition {
    market: string;
    outcome: string;
    sharesHeld: number; // Track actual shares owned
    entryPrice: number;
    exitPrice: number | null;
    invested: number;
    currentValue: number;
    pnl: number;
    closed: boolean;
    trades: {
        timestamp: number;
        side: 'BUY' | 'SELL';
        price: number;
        size: number;
        usdcSize: number;
        traderPercent: number;
        yourSize: number;
    }[];
}

const DEFAULT_TRADER_ADDRESS = '0x7c3db723f1d4d8cb9c550095203b686cb11e5c6b';
const TRADER_ADDRESS = (process.env.SIM_TRADER_ADDRESS || DEFAULT_TRADER_ADDRESS).toLowerCase();
const STARTING_CAPITAL = 1000; // Simulation with $1000 starting capital
const HISTORY_DAYS = (() => {
    const raw = process.env.SIM_HISTORY_DAYS;
    const value = raw ? Number(raw) : 7;
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 7;
})();
// Use the same copy strategy config as real execution
const COPY_STRATEGY_CONFIG = ENV.COPY_STRATEGY_CONFIG;
// Use the same trade aggregation settings as real execution
const TRADE_AGGREGATION_ENABLED = ENV.TRADE_AGGREGATION_ENABLED;
const TRADE_AGGREGATION_WINDOW_SECONDS = ENV.TRADE_AGGREGATION_WINDOW_SECONDS;
const TRADE_AGGREGATION_MIN_TOTAL_USD = 1.0; // Polymarket minimum
const MAX_TRADES_LIMIT = (() => {
    const raw = process.env.SIM_MAX_TRADES;
    const value = raw ? Number(raw) : 5000;
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 5000;
})(); // Trade limit for faster testing

async function fetchBatch(offset: number, limit: number, sinceTimestamp: number): Promise<Trade[]> {
    const response = await axios.get(
        `https://data-api.polymarket.com/activity?user=${TRADER_ADDRESS}&type=TRADE&limit=${limit}&offset=${offset}`,
        {
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
        }
    );

    const trades: Trade[] = response.data.map((item: any) => ({
        id: item.id,
        timestamp: item.timestamp,
        market: item.slug || item.market,
        asset: item.asset,
        side: item.side,
        price: item.price,
        usdcSize: item.usdcSize,
        size: item.size,
        outcome: item.outcome || 'Unknown',
    }));

    return trades.filter((t) => t.timestamp >= sinceTimestamp);
}

async function fetchTraderActivity(): Promise<Trade[]> {
    try {
        const fs = await import('fs');
        const path = await import('path');

        // Check cache first
        const cacheDir = path.join(process.cwd(), 'trader_data_cache');
        const today = new Date().toISOString().split('T')[0];
        const cacheFile = path.join(cacheDir, `${TRADER_ADDRESS}_${HISTORY_DAYS}d_${today}.json`);

        if (fs.existsSync(cacheFile)) {
            console.log(colors.cyan('📦 Loading cached trader activity...'));
            const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            console.log(
                colors.green(`✓ Loaded ${cached.trades.length} trades from cache (${cached.name})`)
            );
            return cached.trades;
        }

        console.log(
            colors.cyan(
                `📊 Fetching trader activity from last ${HISTORY_DAYS} days (with parallel requests)...`
            )
        );

        // Calculate timestamp for history window
        const sinceTimestamp = Math.floor((Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000) / 1000);

        // First, get a sample to estimate total
        const firstBatch = await fetchBatch(0, 100, sinceTimestamp);
        let allTrades: Trade[] = [...firstBatch];

        if (firstBatch.length === 100) {
            // Need to fetch more - do it in parallel batches
            const batchSize = 100;
            const maxParallel = 5; // 5 parallel requests at a time
            let offset = 100;
            let hasMore = true;

            while (hasMore && allTrades.length < MAX_TRADES_LIMIT) {
                // Create batch of parallel requests
                const promises: Promise<Trade[]>[] = [];
                for (let i = 0; i < maxParallel; i++) {
                    promises.push(fetchBatch(offset + i * batchSize, batchSize, sinceTimestamp));
                }

                const results = await Promise.all(promises);
                let addedCount = 0;

                for (const batch of results) {
                    if (batch.length > 0) {
                        allTrades = allTrades.concat(batch);
                        addedCount += batch.length;
                    }
                    if (batch.length < batchSize) {
                        hasMore = false;
                        break;
                    }
                }

                if (addedCount === 0) {
                    hasMore = false;
                }

                // Check limit
                if (allTrades.length >= MAX_TRADES_LIMIT) {
                    console.log(
                        colors.yellow(
                            `⚠️  Reached trade limit (${MAX_TRADES_LIMIT}), stopping fetch...`
                        )
                    );
                    allTrades = allTrades.slice(0, MAX_TRADES_LIMIT);
                    hasMore = false;
                }

                offset += maxParallel * batchSize;
                console.log(colors.gray(`  Fetched ${allTrades.length} trades so far...`));
            }
        }

        const sortedTrades = allTrades.sort((a, b) => a.timestamp - b.timestamp);
        console.log(colors.green(`✓ Fetched ${sortedTrades.length} trades from last 7 days`));

        // Save to cache
        if (!fs.existsSync(cacheDir)) {
            fs.mkdirSync(cacheDir, { recursive: true });
        }

        const cacheData = {
            name: `trader_${TRADER_ADDRESS.slice(0, 6)}_${HISTORY_DAYS}d_${today}`,
            traderAddress: TRADER_ADDRESS,
            fetchedAt: new Date().toISOString(),
            period: `${HISTORY_DAYS}_days`,
            totalTrades: sortedTrades.length,
            trades: sortedTrades,
        };

        fs.writeFileSync(cacheFile, JSON.stringify(cacheData, null, 2), 'utf8');
        console.log(colors.green(`✓ Cached trades to: ${cacheFile}\n`));

        return sortedTrades;
    } catch (error) {
        console.error(colors.red('Error fetching trader activity:'), error);
        throw error;
    }
}

async function fetchTraderPositions(): Promise<Position[]> {
    try {
        console.log(colors.cyan('📈 Fetching trader positions...'));
        const response = await axios.get(
            `https://data-api.polymarket.com/positions?user=${TRADER_ADDRESS}`,
            {
                timeout: 10000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                },
            }
        );

        console.log(colors.green(`✓ Fetched ${response.data.length} positions`));
        return response.data;
    } catch (error) {
        console.error(colors.red('Error fetching positions:'), error);
        throw error;
    }
}

interface PendingTrade {
    trade: Trade;
    orderSize: number;
    timestamp: number;
}

async function simulateCopyTrading(trades: Trade[]): Promise<SimulationResult> {
    console.log(colors.cyan('\n🎮 Starting simulation...\n'));

    if (TRADE_AGGREGATION_ENABLED) {
        console.log(colors.yellow(`📊 Trade aggregation enabled: ${TRADE_AGGREGATION_WINDOW_SECONDS}s window\n`));
    }

    let yourCapital = STARTING_CAPITAL;
    let totalInvested = 0;
    let copiedTrades = 0;
    let skippedTrades = 0;

    const positions = new Map<string, SimulatedPosition>();
    // Track bought shares per position for accurate SELL calculations (like myBoughtSize in real execution)
    const trackedBoughtShares = new Map<string, number>();

    // Trade aggregation buffer (same logic as real execution)
    const aggregationBuffer = new Map<string, PendingTrade[]>();

    /**
     * Execute a buy trade (either individual or aggregated)
     */
    const executeBuyTrade = (trade: Trade, orderSize: number) => {
        const positionKey = `${trade.asset}:${trade.outcome}`;
        const sharesReceived = orderSize / trade.price;

        if (!positions.has(positionKey)) {
            positions.set(positionKey, {
                market: trade.market || trade.asset || 'Unknown market',
                outcome: trade.outcome,
                sharesHeld: 0,
                entryPrice: trade.price,
                exitPrice: null,
                invested: 0,
                currentValue: 0,
                pnl: 0,
                closed: false,
                trades: [],
            });
            trackedBoughtShares.set(positionKey, 0);
        }

        const pos = positions.get(positionKey)!;

        // Track shares properly
        pos.sharesHeld += sharesReceived;
        pos.invested += orderSize;
        pos.currentValue = pos.sharesHeld * trade.price;

        // Track bought shares for SELL calculations
        trackedBoughtShares.set(positionKey, (trackedBoughtShares.get(positionKey) || 0) + sharesReceived);

        pos.trades.push({
            timestamp: trade.timestamp,
            side: 'BUY',
            price: trade.price,
            size: sharesReceived,
            usdcSize: orderSize,
            traderPercent: (trade.usdcSize / 100000) * 100,
            yourSize: orderSize,
        });

        yourCapital -= orderSize;
        totalInvested += orderSize;
        copiedTrades++;
    };

    /**
     * Process aggregated trades from buffer
     */
    const processAggregatedTrades = (currentTimestamp: number) => {
        for (const [key, pendingTrades] of aggregationBuffer.entries()) {
            const firstTrade = pendingTrades[0];
            const timeElapsed = currentTimestamp - firstTrade.timestamp;

            // Check if window has passed
            if (timeElapsed >= TRADE_AGGREGATION_WINDOW_SECONDS) {
                // Calculate total size and weighted average price
                let totalUsdcSize = 0;
                let totalValue = 0;

                for (const pending of pendingTrades) {
                    totalUsdcSize += pending.orderSize;
                    totalValue += pending.orderSize * pending.trade.price;
                }

                if (totalUsdcSize >= TRADE_AGGREGATION_MIN_TOTAL_USD) {
                    // Execute aggregated trade
                    const avgPrice = totalValue / totalUsdcSize;
                    const aggregatedTrade: Trade = {
                        ...firstTrade.trade,
                        usdcSize: totalUsdcSize,
                        price: avgPrice,
                    };

                    executeBuyTrade(aggregatedTrade, totalUsdcSize);
                } else {
                    // Skip - total too small
                    skippedTrades += pendingTrades.length;
                }

                // Remove from buffer
                aggregationBuffer.delete(key);
            }
        }
    };

    for (const trade of trades) {
        const positionKey = `${trade.asset}:${trade.outcome}`;

        if (trade.side === 'BUY') {
            // Process any pending aggregated trades first (based on timestamp)
            if (TRADE_AGGREGATION_ENABLED) {
                processAggregatedTrades(trade.timestamp);
            }

            // BUY LOGIC: Use same copy strategy as real execution
            const currentPositionValue = positions.has(positionKey)
                ? positions.get(positionKey)!.invested
                : 0;

            // Calculate order size using real execution logic
            const orderCalc = calculateOrderSize(
                COPY_STRATEGY_CONFIG,
                trade.usdcSize,
                yourCapital,
                currentPositionValue
            );

            // Skip if order cannot be executed
            if (orderCalc.finalAmount === 0) {
                skippedTrades++;
                continue;
            }

            const orderSize = orderCalc.finalAmount;

            // TRADE AGGREGATION LOGIC (same as real execution)
            if (TRADE_AGGREGATION_ENABLED && orderSize < TRADE_AGGREGATION_MIN_TOTAL_USD) {
                // Add to aggregation buffer
                const aggKey = `${trade.asset}:${trade.outcome}`;

                if (!aggregationBuffer.has(aggKey)) {
                    aggregationBuffer.set(aggKey, []);
                }

                aggregationBuffer.get(aggKey)!.push({
                    trade,
                    orderSize,
                    timestamp: trade.timestamp,
                });

                // Don't execute immediately - wait for aggregation window
                continue;
            }

            // Execute immediately if above threshold or aggregation disabled
            executeBuyTrade(trade, orderSize);
        } else if (trade.side === 'SELL') {
            // SELL LOGIC: Match real execution logic
            if (!positions.has(positionKey)) {
                skippedTrades++;
                continue;
            }

            const pos = positions.get(positionKey)!;

            if (pos.sharesHeld <= 0) {
                skippedTrades++;
                continue;
            }

            // Get tracked bought shares (like myBoughtSize in real execution)
            const totalBoughtShares = trackedBoughtShares.get(positionKey) || 0;

            let sharesToSell: number;

            // Calculate trader's sell percentage (need to estimate trader's position size)
            // This is a limitation of simulation - we don't have real-time trader position data
            const traderSellShares = trade.size;

            // Estimate trader's position before this sell
            // We approximate by assuming trader's position is proportional to their order history
            // This is the best we can do without real-time position data
            const estimatedTraderPositionBefore = traderSellShares / 0.2; // Assume 20% sell as average
            const traderSellPercent = Math.min(traderSellShares / estimatedTraderPositionBefore, 1.0);

            // Use tracked bought shares if available (like real execution)
            if (totalBoughtShares > 0) {
                sharesToSell = totalBoughtShares * traderSellPercent;
            } else {
                sharesToSell = pos.sharesHeld * traderSellPercent;
            }

            // Apply tiered multiplier (same as real execution SELL logic)
            const multiplier = getTradeMultiplier(COPY_STRATEGY_CONFIG, trade.usdcSize);
            sharesToSell *= multiplier;

            // Cap to available shares
            sharesToSell = Math.min(sharesToSell, pos.sharesHeld);

            // Check minimum (1 token minimum like real execution)
            if (sharesToSell < 1.0) {
                skippedTrades++;
                continue;
            }

            const sellAmount = sharesToSell * trade.price;

            pos.sharesHeld -= sharesToSell;
            pos.currentValue = pos.sharesHeld * trade.price;
            pos.exitPrice = trade.price;

            pos.trades.push({
                timestamp: trade.timestamp,
                side: 'SELL',
                price: trade.price,
                size: sharesToSell,
                usdcSize: sellAmount,
                traderPercent: traderSellPercent * 100,
                yourSize: sellAmount,
            });

            yourCapital += sellAmount;

            if (pos.sharesHeld < 0.01) {
                pos.closed = true;
                // Calculate final P&L
                const totalBought = pos.trades
                    .filter((t) => t.side === 'BUY')
                    .reduce((sum, t) => sum + t.usdcSize, 0);
                const totalSold = pos.trades
                    .filter((t) => t.side === 'SELL')
                    .reduce((sum, t) => sum + t.usdcSize, 0);
                pos.pnl = totalSold - totalBought;
            }

            copiedTrades++;
        }
    }

    // Process any remaining aggregated trades at the end
    if (TRADE_AGGREGATION_ENABLED && aggregationBuffer.size > 0) {
        console.log(colors.yellow(`\n📊 Processing ${aggregationBuffer.size} remaining aggregated trade group(s)...\n`));

        // Force process all remaining trades (simulate end of time window)
        for (const [key, pendingTrades] of aggregationBuffer.entries()) {
            let totalUsdcSize = 0;
            let totalValue = 0;

            for (const pending of pendingTrades) {
                totalUsdcSize += pending.orderSize;
                totalValue += pending.orderSize * pending.trade.price;
            }

            if (totalUsdcSize >= TRADE_AGGREGATION_MIN_TOTAL_USD) {
                // Execute aggregated trade
                const firstTrade = pendingTrades[0];
                const avgPrice = totalValue / totalUsdcSize;
                const aggregatedTrade: Trade = {
                    ...firstTrade.trade,
                    usdcSize: totalUsdcSize,
                    price: avgPrice,
                };

                executeBuyTrade(aggregatedTrade, totalUsdcSize);
            } else {
                // Skip - total too small
                skippedTrades += pendingTrades.length;
            }
        }
    }

    // Calculate current values based on trader's current positions
    const traderPositions = await fetchTraderPositions();
    let totalCurrentValue = yourCapital;
    let unrealizedPnl = 0;
    let realizedPnl = 0;

    for (const [key, simPos] of positions.entries()) {
        if (!simPos.closed) {
            // Find matching trader position to get current value
            const assetId = key.split(':')[0];
            const traderPos = traderPositions.find((tp) => tp.asset === assetId);

            if (traderPos) {
                const currentPrice = traderPos.currentValue / traderPos.size;
                // Use tracked sharesHeld instead of recalculating
                simPos.currentValue = simPos.sharesHeld * currentPrice;
            }

            simPos.pnl = simPos.currentValue - simPos.invested;
            unrealizedPnl += simPos.pnl;
            totalCurrentValue += simPos.currentValue;
        } else {
            // Closed position - P&L already calculated
            realizedPnl += simPos.pnl;
        }
    }

    const currentCapital =
        yourCapital +
        Array.from(positions.values())
            .filter((p) => !p.closed)
            .reduce((sum, p) => sum + p.currentValue, 0);

    const totalPnl = currentCapital - STARTING_CAPITAL;
    const roi = (totalPnl / STARTING_CAPITAL) * 100;

    return {
        id: `sim_${TRADER_ADDRESS.slice(0, 8)}_${Date.now()}`,
        name: `${COPY_STRATEGY_CONFIG.strategy}_${TRADER_ADDRESS.slice(0, 6)}_${HISTORY_DAYS}d`,
        logic: COPY_STRATEGY_CONFIG.strategy.toLowerCase(),
        timestamp: Date.now(),
        traderAddress: TRADER_ADDRESS,
        startingCapital: STARTING_CAPITAL,
        currentCapital,
        totalTrades: trades.length,
        copiedTrades,
        skippedTrades,
        totalInvested,
        currentValue: totalCurrentValue,
        realizedPnl,
        unrealizedPnl,
        totalPnl,
        roi,
        positions: Array.from(positions.values()),
    };
}

function printReport(result: SimulationResult) {
    console.log('\n' + colors.cyan('═'.repeat(80)));
    console.log(colors.cyan('  📊 COPY TRADING SIMULATION REPORT'));
    console.log(colors.cyan('═'.repeat(80)) + '\n');

    console.log('Trader:', colors.blue(result.traderAddress));
    console.log('Strategy:', colors.yellow(COPY_STRATEGY_CONFIG.strategy));
    console.log('Copy Size:', colors.yellow(`${COPY_STRATEGY_CONFIG.copySize}`));

    // Show tiered multipliers if configured
    if (COPY_STRATEGY_CONFIG.tieredMultipliers && COPY_STRATEGY_CONFIG.tieredMultipliers.length > 0) {
        console.log('Tiered Multipliers:', colors.yellow('Enabled'));
        COPY_STRATEGY_CONFIG.tieredMultipliers.forEach(tier => {
            const rangeStr = tier.max === null ? `$${tier.min}+` : `$${tier.min}-${tier.max}`;
            console.log(`  ${rangeStr}: ${tier.multiplier}x`);
        });
    } else if (COPY_STRATEGY_CONFIG.tradeMultiplier && COPY_STRATEGY_CONFIG.tradeMultiplier !== 1.0) {
        console.log('Multiplier:', colors.yellow(`${COPY_STRATEGY_CONFIG.tradeMultiplier}x`));
    }

    console.log('Max Order Size:', colors.gray(`$${COPY_STRATEGY_CONFIG.maxOrderSizeUSD}`));
    console.log('Min Order Size:', colors.gray(`$${COPY_STRATEGY_CONFIG.minOrderSizeUSD}`));

    if (TRADE_AGGREGATION_ENABLED) {
        console.log('Trade Aggregation:', colors.yellow(`Enabled (${TRADE_AGGREGATION_WINDOW_SECONDS}s window)`));
    }

    console.log();

    console.log(colors.bold('Capital:'));
    console.log(`  Starting: ${colors.green('$' + result.startingCapital.toFixed(2))}`);
    console.log(`  Current:  ${colors.green('$' + result.currentCapital.toFixed(2))}`);
    console.log();

    console.log(colors.bold('Performance:'));
    const pnlColor = result.totalPnl >= 0 ? colors.green : colors.red;
    const roiColor = result.roi >= 0 ? colors.green : colors.red;
    const pnlSign = result.totalPnl >= 0 ? '+' : '';
    const roiSign = result.roi >= 0 ? '+' : '';
    console.log(`  Total P&L:     ${pnlColor(pnlSign + '$' + result.totalPnl.toFixed(2))}`);
    console.log(`  ROI:           ${roiColor(roiSign + result.roi.toFixed(2) + '%')}`);
    console.log(
        `  Realized:      ${result.realizedPnl >= 0 ? '+' : ''}$${result.realizedPnl.toFixed(2)}`
    );
    console.log(
        `  Unrealized:    ${result.unrealizedPnl >= 0 ? '+' : ''}$${result.unrealizedPnl.toFixed(2)}`
    );
    console.log();

    console.log(colors.bold('Trades:'));
    console.log(`  Total trades:  ${colors.cyan(String(result.totalTrades))}`);
    console.log(`  Copied:        ${colors.green(String(result.copiedTrades))}`);
    console.log(
        `  Skipped:       ${colors.yellow(String(result.skippedTrades))} (below minimum or insufficient funds)`
    );
    console.log();

    const openPositions = result.positions.filter((p) => !p.closed);
    const closedPositions = result.positions.filter((p) => p.closed);

    console.log(colors.bold('Open Positions:'));
    console.log(`  Count: ${openPositions.length}\n`);

    openPositions.slice(0, 10).forEach((pos, i) => {
        const pnlStr =
            pos.pnl >= 0
                ? colors.green(`+$${pos.pnl.toFixed(2)}`)
                : colors.red(`-$${Math.abs(pos.pnl).toFixed(2)}`);
        const marketLabel = (pos.market || 'Unknown market').slice(0, 50);
        console.log(`  ${i + 1}. ${marketLabel}`);
        console.log(
            `     Outcome: ${pos.outcome} | Invested: $${pos.invested.toFixed(2)} | Value: $${pos.currentValue.toFixed(2)} | P&L: ${pnlStr}`
        );
    });

    if (openPositions.length > 10) {
        console.log(colors.gray(`\n  ... and ${openPositions.length - 10} more positions`));
    }

    if (closedPositions.length > 0) {
        console.log('\n' + colors.bold('Closed Positions:'));
        console.log(`  Count: ${closedPositions.length}\n`);

        closedPositions.slice(0, 5).forEach((pos, i) => {
            const pnlStr =
                pos.pnl >= 0
                    ? colors.green(`+$${pos.pnl.toFixed(2)}`)
                    : colors.red(`-$${Math.abs(pos.pnl).toFixed(2)}`);
            const marketLabel = (pos.market || 'Unknown market').slice(0, 50);
            console.log(`  ${i + 1}. ${marketLabel}`);
            console.log(`     Outcome: ${pos.outcome} | P&L: ${pnlStr}`);
        });

        if (closedPositions.length > 5) {
            console.log(
                colors.gray(`\n  ... and ${closedPositions.length - 5} more closed positions`)
            );
        }
    }

    console.log('\n' + colors.cyan('═'.repeat(80)) + '\n');
}

async function main() {
    console.log(colors.cyan('\n🚀 POLYMARKET COPY TRADING PROFITABILITY SIMULATOR\n'));
    console.log(colors.gray(`Trader: ${TRADER_ADDRESS}`));
    console.log(colors.gray(`Starting Capital: $${STARTING_CAPITAL}`));
    console.log(colors.gray(`Strategy: ${COPY_STRATEGY_CONFIG.strategy}`));
    console.log(colors.gray(`Copy Size: ${COPY_STRATEGY_CONFIG.copySize}`));

    if (COPY_STRATEGY_CONFIG.tieredMultipliers && COPY_STRATEGY_CONFIG.tieredMultipliers.length > 0) {
        console.log(colors.gray(`Tiered Multipliers: ${COPY_STRATEGY_CONFIG.tieredMultipliers.length} tiers configured`));
    } else if (COPY_STRATEGY_CONFIG.tradeMultiplier && COPY_STRATEGY_CONFIG.tradeMultiplier !== 1.0) {
        console.log(colors.gray(`Multiplier: ${COPY_STRATEGY_CONFIG.tradeMultiplier}x`));
    }

    if (TRADE_AGGREGATION_ENABLED) {
        console.log(colors.gray(`Trade Aggregation: Enabled (${TRADE_AGGREGATION_WINDOW_SECONDS}s window)`));
    }

    console.log(
        colors.gray(`History window: ${HISTORY_DAYS} day(s), max trades: ${MAX_TRADES_LIMIT}\n`)
    );

    try {
        const trades = await fetchTraderActivity();
        const result = await simulateCopyTrading(trades);
        printReport(result);

        // Save to JSON file
        const fs = await import('fs');
        const path = await import('path');
        const resultsDir = path.join(process.cwd(), 'simulation_results');

        if (!fs.existsSync(resultsDir)) {
            fs.mkdirSync(resultsDir, { recursive: true });
        }

        const tag = (() => {
            const raw = process.env.SIM_RESULT_TAG;
            if (!raw) return '';
            return '_' + raw.trim().replace(/[^a-zA-Z0-9-_]+/g, '-');
        })();
        const strategyName = COPY_STRATEGY_CONFIG.strategy.toLowerCase();
        const filename = `${strategyName}_${TRADER_ADDRESS}_${HISTORY_DAYS}d${tag}_${new Date().toISOString().split('T')[0]}.json`;
        const filepath = path.join(resultsDir, filename);

        fs.writeFileSync(filepath, JSON.stringify(result, null, 2), 'utf8');
        console.log(colors.green(`✓ Results saved to: ${filepath}\n`));

        console.log(colors.green('✓ Simulation completed successfully!\n'));
    } catch (error) {
        console.error(colors.red('\n✗ Simulation failed:'), error);
        process.exit(1);
    }
}

main();
