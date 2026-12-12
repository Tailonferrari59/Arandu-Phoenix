import fs from "node:fs";
import path from "node:path";

function parseCSV(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  
  const headers = lines[0].split(";");
  const trades = [];
  
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(";");
    if (cols.length < headers.length) continue;
    
    const trade = {};
    headers.forEach((h, idx) => trade[h] = cols[idx]);
    trades.push(trade);
  }
  return trades;
}

function analyzeTrades(trades, symbol) {
  if (!trades.length) return { symbol, trades: 0 };
  
  const results = trades.map(t => ({
    date: t["2026.09.22 11:52:13"] ? Object.keys(t)[0] : Object.values(t)[0],
    request_id: t["BTCUSDm_1790073600_A195952882_P1_T-1"] ? Object.values(t)[1] : Object.values(t)[1],
    symbol: t["BTCUSDm"] ? Object.values(t)[2] : Object.values(t)[2],
    duration: parseInt(Object.values(t)[3]) || 0,
    direction: Object.values(t)[4],
    action: Object.values(t)[5],
    confidence: parseFloat(Object.values(t)[6]) || 0,
    ai1: Object.values(t)[7],
    ai2: Object.values(t)[8],
    ai3: Object.values(t)[9],
    pnl: parseFloat(Object.values(t)[10]) || 0,
  })).filter(t => t.pnl !== 0 && t.pnl !== undefined);

  const wins = results.filter(t => t.pnl > 0);
  const losses = results.filter(t => t.pnl < 0);
  const total = results.length;
  const winCount = wins.length;
  const lossCount = losses.length;
  const winRate = total > 0 ? (winCount / total * 100).toFixed(1) : 0;
  const totalPnl = results.reduce((sum, t) => sum + t.pnl, 0);
  const avgWin = winCount > 0 ? (wins.reduce((s, t) => s + t.pnl, 0) / winCount).toFixed(2) : 0;
  const avgLoss = lossCount > 0 ? (losses.reduce((s, t) => s + t.pnl, 0) / lossCount).toFixed(2) : 0;
  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : "inf";
  const maxWin = wins.length ? Math.max(...wins.map(t => t.pnl)).toFixed(2) : 0;
  const maxLoss = losses.length ? Math.min(...losses.map(t => t.pnl)).toFixed(2) : 0;
  const avgDuration = results.length > 0 ? (results.reduce((s, t) => s + t.duration, 0) / results.length).toFixed(0) : 0;
  
  // By direction
  const buys = results.filter(t => t.direction === "BUY");
  const sells = results.filter(t => t.direction === "SELL");
  
  // Consecutive losses/wins
  let maxConsecWins = 0, maxConsecLosses = 0, currWins = 0, currLosses = 0;
  for (const t of results) {
    if (t.pnl > 0) { currWins++; currLosses = 0; maxConsecWins = Math.max(maxConsecWins, currWins); }
    else { currLosses++; currWins = 0; maxConsecLosses = Math.max(maxConsecLosses, currLosses); }
  }
  
  // Expectancy
  const expectancy = ((winRate/100) * avgWin) - ((100-winRate)/100 * Math.abs(avgLoss));
  
  return {
    symbol,
    totalTrades: total,
    wins: winCount,
    losses: lossCount,
    winRate: `${winRate}%`,
    netPnl: totalPnl.toFixed(2),
    avgWin,
    avgLoss,
    profitFactor,
    maxWin,
    maxLoss,
    avgDuration: `${avgDuration} min`,
    maxConsecWins,
    maxConsecLosses,
    expectancy: expectancy.toFixed(2),
    buyStats: {
      trades: buys.length,
      wins: buys.filter(t => t.pnl > 0).length,
      winRate: buys.length ? ((buys.filter(t => t.pnl > 0).length / buys.length) * 100).toFixed(1) : 0,
      netPnl: buys.reduce((s, t) => s + t.pnl, 0).toFixed(2),
    },
    sellStats: {
      trades: sells.length,
      wins: sells.filter(t => t.pnl > 0).length,
      winRate: sells.length ? ((sells.filter(t => t.pnl > 0).length / sells.length) * 100).toFixed(1) : 0,
      netPnl: sells.reduce((s, t) => s + t.pnl, 0).toFixed(2),
    },
  };
}

function analyzeAll() {
  const basePath = "C:\\Users\\tailo\\AppData\\Roaming\\MetaQuotes\\Terminal\\Common\\Files\\Phoenix_Supervisor_Files";
  const symbols = ["BTCUSDm", "ETHUSDm", "XAUUSDm"];
  
  const results = {};
  
  for (const symbol of symbols) {
    const filePath = path.join(basePath, symbol, "Logs", "Supervisor_Results.csv");
    if (!fs.existsSync(filePath)) {
      console.log(`Arquivo não encontrado: ${filePath}`);
      continue;
    }
    
    const trades = parseCSV(filePath);
    console.log(`\n${symbol}: ${trades.length} linhas lidas`);
    results[symbol] = analyzeTrades(trades, symbol);
  }
  
  // Summary
  console.log("\n" + "=".repeat(60));
  console.log("RESUMO ESTATÍSTICO");
  console.log("=".repeat(60));
  
  let grandTotal = 0, grandWins = 0, grandPnl = 0;
  
  for (const [symbol, stats] of Object.entries(results)) {
    console.log(`\n--- ${symbol} ---`);
    console.log(`  Trades: ${stats.totalTrades} (W: ${stats.wins} | L: ${stats.losses})`);
    console.log(`  Win Rate: ${stats.winRate}`);
    console.log(`  Net PnL: $${stats.netPnl}`);
    console.log(`  Profit Factor: ${stats.profitFactor}`);
    console.log(`  Avg Win: $${stats.avgWin} | Avg Loss: $${stats.avgLoss}`);
    console.log(`  Max Win: $${stats.maxWin} | Max Loss: $${stats.maxLoss}`);
    console.log(`  Avg Duration: ${stats.avgDuration}`);
    console.log(`  Max Consec Wins: ${stats.maxConsecWins} | Max Consec Losses: ${stats.maxConsecLosses}`);
    console.log(`  Expectancy: $${stats.expectancy}/trade`);
    console.log(`  BUY: ${stats.buyStats.trades} trades | WR: ${stats.buyStats.winRate}% | PnL: $${stats.buyStats.netPnl}`);
    console.log(`  SELL: ${stats.sellStats.trades} trades | WR: ${stats.sellStats.winRate}% | PnL: $${stats.sellStats.netPnl}`);
    
    grandTotal += stats.totalTrades;
    grandWins += stats.wins;
    grandPnl += parseFloat(stats.netPnl);
  }
  
  const grandWR = grandTotal > 0 ? ((grandWins / grandTotal) * 100).toFixed(1) : 0;
  console.log(`\n${"=".repeat(60)}`);
  console.log(`GERAL: ${grandTotal} trades | WR: ${grandWR}% | Net: $${grandPnl.toFixed(2)}`);
  console.log("=".repeat(60));
}

analyzeAll();