import { CoinDCX } from './coindcx.mjs';
import { Ledger, dayOf, money } from './ledger.mjs';
import { analyze, fiveMinuteTrend, qualityGate, strategies } from './strategy.mjs';
import { writeFile } from 'node:fs/promises';

// Historical order books are unavailable. Model a 0.15% spread and keep the
// ledger's 0.05% per-side slippage and published INR spot commission + GST.
function quote(key,price,time) {
  return {key,price,time,feedTime:time,live:true,bid:price*.99925,ask:price*1.00075,
    bidQuantity:Infinity,askQuantity:Infinity,lastQuantity:1};
}
function replay(bars,instrument,from,to,allocationPct,quality,enabled=strategies) {
  const ledger=new Ledger(':memory:');
  ledger.state.settings.allocationPct=allocationPct;
  const session={end:Infinity};
  ledger.command('RUNNING',bars[from].time);
  let minimum=0, candidates=0;
  for(let i=from;i<to;i++) {
    const bar=bars[i],now=bar.time;
    const past=bars.slice(Math.max(0,i-600),i);
    // Any existing simulated stop/target is observed at the next open,
    // with an adverse-first rule when both intrabar levels are touched.
    ledger.expire(now,()=>true);
    ledger.tick(quote(instrument.key,bar.open,now),instrument,session,now);
    const p=ledger.state.positions[instrument.key];
    if (p) {
      const point=bar.low<=p.stop?bar.low:bar.high>=p.target?bar.high:bar.close;
      ledger.tick(quote(instrument.key,point,now+30000),instrument,session,now+30000);
      ledger.tick(quote(instrument.key,bar.close,now+59999),instrument,session,now+59999);
    }
    ledger.sample(now+59999);
    const last=past.at(-1);
    if (!last || now-last.time!==60000 || p || i+1>=to) continue;
    // The signal uses only candles complete before this bar. Submit using
    // this bar's observed open; only the following bar can fill the limit.
    const tick=quote(instrument.key,bar.open,now);
    const decision=analyze(past,tick,enabled,dayOf,quality);
    if(decision.action!=='BUY') continue;
    const confirmation=fiveMinuteTrend(past,now);
    if(quality?qualityGate(decision,confirmation,fiveMinuteTrend(past,now,15),tick):confirmation.state!=='BULLISH') continue;
    candidates++;
    const plan=ledger.assessEntry(tick,instrument,now);
    if(plan.reason?.startsWith('MINIMUM ORDER VALUE')) minimum++;
    // Replay a limit worth one historical bar. Real orders expire sooner.
    if(plan.qty && ledger.submit(tick,instrument,decision.strategy,now).startsWith('Paper limit')) {
      ledger.state.orders.at(-1).expires=now+61000;
    }
  }
  const end=bars[to-1];
  ledger.command('EMERGENCY',end.time+60000);
  const finalTick=quote(instrument.key,end.close,end.time+59999);
  // Score any still-open position mark-to-market at the final published price.
  const wallet=ledger.wallet(finalTick.time);
  const trades=ledger.state.trades;
  const wins=trades.reduce((sum,t)=>sum+Math.max(0,t.pnl),0);
  const losses=trades.reduce((sum,t)=>sum+Math.max(0,-t.pnl),0);
  const result={candidates,minimum,closed:trades.length,open:Object.keys(ledger.state.positions).length,
    net:wallet.all,fees:wallet.fees,tds:ledger.state.tdsWithheld??0,winRate:trades.length?wallet.winRate:null,
    expectancy:trades.length?money(wallet.realized/trades.length):null,
    profitFactor:losses?Math.round(100*wins/losses)/100:wins?'infinite':null,
    drawdown:Math.round(wallet.drawdown*100)/100};
  ledger.db.close();
  return result;
}
const provider=new CoinDCX(AbortSignal.timeout(30000));
const markets=await provider.discover(['COINDCX:BTC','COINDCX:ETH','COINDCX:SOL']);
const perStrategy=[],comparisons=[];
for(const market of markets) {
  const raw=await provider.json('/market_data/candles',{pair:market.key,interval:'1m',limit:1000});
  const bars=raw.filter(bar=>bar.time+60000<=Date.now()).sort((a,b)=>a.time-b.time);
  const instrument={...market};
  if (bars.length<650) throw new Error('Insufficient completed history for '+market.symbol);
  const split=Math.floor((bars.length+600)/2);
  const windows=[['forward-1',600,split],['forward-2',split,bars.length]];
  for(const [window,from,to] of windows) {
    const result={market:market.symbol,window,from:new Date(bars[from].time).toISOString(),bars:to-from,
      previousRules:replay(bars,instrument,from,to,50,false),
      qualityRulesComparison:replay(bars,instrument,from,to,50,true),
      qualityRulesDefault:replay(bars,instrument,from,to,1,true)};
    comparisons.push(result);
    console.log(JSON.stringify(result));
  }
  for (const quality of [false,true]) for (const strategy of strategies) {
    const results=windows.map(([,from,to])=>replay(bars,instrument,from,to,1,quality,[strategy]));
    perStrategy.push({symbol:instrument.symbol,strategy,quality,allocationPct:1,results,
      approved:results.every(result=>result.closed>=5&&result.expectancy>0&&result.net>0)});
  }
}
const report={version:1,feeModel:'coindcx-general-inr-v1',createdAt:new Date().toISOString(),
  assumptions:{spreadPct:0.15,slippagePerSidePct:0.05,fill:'next bar open under the limit',minimumClosedPerWindow:5},
  comparisons,perStrategy};
if (process.argv.includes('--write')) await writeFile('data/strategy-validation.json',JSON.stringify(report,null,2)+'\n');
console.log('Validation approvals: '+perStrategy.filter(result=>result.approved).length+' / '+perStrategy.length);
