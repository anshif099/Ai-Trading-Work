import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../server/agent.mjs';
import { Ledger, money, spotCharges } from '../server/ledger.mjs';
import { CoinDCX } from '../server/coindcx.mjs';
import { EventEmitter } from 'node:events';
import { fiveMinuteTrend } from '../server/strategy.mjs';

const now=Date.parse('2026-12-06T16:00:00Z'); // Sunday
const instrument={ key:'COINDCX:BTC',symbol:'BTC',exchange:'COINDCX',segment:'COINDCX_SPOT',
  marketType:'crypto',quantityStep:0.00001,minQuantity:0.00001,minNotional:100,feeRate:0.0059 };
const frame=(time,price=5000000)=>({time,live:true,ticks:[{
  key:instrument.key,time,price,lastQuantity:0.00003,bid:price-100,ask:price+100,bidQuantity:0.5,askQuantity:0.5,bars:[]
}]});
test('A later public spot tick marks the chart and portfolio at the same INR price',()=>{
  const ledger=new Ledger(':memory:');
  ledger.state.settings.allocationPct=50;
  const agent=new Agent(ledger);
  ledger.state.settings.marketMode='crypto';
  agent.feed={connected:true,provider:'CoinDCX',label:'CoinDCX INR spot'};
  agent.instruments.set(instrument.key,instrument);
  agent.frame(frame(now),now);
  assert.equal(ledger.state.settings.provider,'None');
  assert.equal(agent.snapshot(now).market,'CRYPTO · 24/7');
  agent.control('START',now);
  assert.match(ledger.submit(agent.ticks.get(instrument.key),instrument,'EMA crossover',now),/pending/);
  agent.frame(frame(now),now);
  assert.equal(ledger.state.orders[0].status,'PENDING');
  agent.frame(frame(now+1000),now+1000);
  const opening=ledger.state.orders[0];
  assert.equal(opening.status,'FILLED');
  assert.ok(opening.qty>0 && opening.qty<1);
  agent.control('STOP',now+1500);
  const newMark=5042000;
  agent.frame(frame(now+2000,newMark),now+2000);
  const snapshot=agent.snapshot(now+2000);
  assert.equal(snapshot.instruments[0].liveCandle.close,newMark);
  assert.equal(snapshot.instruments[0].price,snapshot.positions[0].mark);
  assert.equal(snapshot.wallet.equity,money(snapshot.wallet.cash+newMark*opening.qty));
  assert.equal(snapshot.wallet.all,snapshot.wallet.unrealized);
  assert.equal(snapshot.wallet.fees,opening.fee);
  agent.control('EMERGENCY',now+2500);
  agent.frame(frame(now+3000,newMark),now+3000);
  agent.frame(frame(now+4000,newMark),now+4000);
  assert.equal(ledger.state.trades.length,1);
  assert.equal(ledger.wallet(now+4000).unrealized,0);
  const exit=ledger.state.orders.at(-1);
  assert.equal(exit.feeBreakdown.liquidity,'TAKER');
  assert.equal(exit.feeBreakdown.tds,money(exit.gross*.01));
  assert.equal(ledger.wallet(now+4000).equity,money(ledger.state.cash+exit.feeBreakdown.tds));
  const settled=ledger.state.cash;
  agent.frame(frame(now+4000,newMark),now+4000);
  assert.equal(ledger.state.cash,settled);
  ledger.verify();
  ledger.reset(now+5000);
  assert.equal(ledger.state.cash,1000);
  ledger.db.close();
});

test('General INR spot charges are assessed once at execution value',()=>{
  for (const liquidity of ['MAKER','TAKER']) {
    const buy=spotCharges(2000,'BUY',liquidity);
    assert.deepEqual([buy.commission,buy.gst,buy.fee,buy.tds],[10,1.8,11.8,0]);
    const sell=spotCharges(2000,'SELL',liquidity);
    assert.deepEqual([sell.commission,sell.gst,sell.fee,sell.tds],[10,1.8,11.8,20]);
  }
});

test('Production validation requires a passing report for the exact strategy and allocation',()=>{
  const ledger=new Ledger(':memory:');
  const rejected=new Agent(ledger,undefined,[]);
  assert.equal(rejected.validated(instrument,'EMA crossover'),false);
  const approved=new Agent(ledger,undefined,[{approved:true,symbol:'BTC',strategy:'EMA crossover',
    allocationPct:1,mode:'BALANCED'}]);
  assert.equal(approved.validated(instrument,'EMA crossover'),true);
  ledger.state.settings.allocationPct=10;
  assert.equal(approved.validated(instrument,'EMA crossover'),false);
  assert.equal(approved.validated(instrument,'Trend following'),false);
  ledger.db.close();
});
test('CoinDCX discovery only uses published INR spot metadata and public candle routes',async()=>{
  const URLs=[];
  const provider=new CoinDCX(new AbortController().signal,async (url,options)=>{
    assert.equal(options.method,undefined);
    assert.equal(options.headers,undefined);
    URLs.push(new URL(url).pathname);
    if (url.includes('markets_details')) return Response.json([{
      pair:'I-BTC_INR',base_currency_short_name:'INR',target_currency_short_name:'BTC',status:'active',min_quantity:'0.00001',step:'0.00001',min_notional:'100'
    }]);
    return Response.json([{time:now-60000,open:5000000,high:5010000,low:4990000,close:5001000,volume:0.002}]);
  });
  const [market]=await provider.discover(['COINDCX:BTC']);
  assert.equal(market.quoteCurrency,'INR');
  const [bar]=await provider.history(market.key);
  assert.equal(bar.close,5001000);
  assert.deepEqual(URLs,['/exchange/v1/markets_details','/market_data/candles']);
});

test('CoinDCX falls back to dated public REST trades after WebSocket failure',async()=>{
  class BrokenSocket extends EventEmitter {
    connect() { this.emit('connect_error',Object.assign(new Error('Network unreachable'),{code:'ENETUNREACH'})); }
    disconnect() {}
  }
  const controller=new AbortController();
  const diagnostics={};
  const tickTime=Date.now()-500;
  const provider=new CoinDCX(controller.signal,async url=>{
    if (url.includes('orderbook')) return Response.json({timestamp:tickTime,bids:{100:2},asks:{100.1:3}});
    if (url.includes('trade_history')) return Response.json([{T:tickTime,p:100.04,q:0.2}]);
    throw new Error('Unexpected fixture route');
  },()=>new BrokenSocket());
  provider.diagnostics=patch=>Object.assign(diagnostics,patch);
  provider.instruments=[{key:'I-BTC_INR',feedSymbol:'BTCINR'}];
  const statuses=[], frames=[];
  await provider.stream(['I-BTC_INR'],status=>statuses.push(status),data=>{
    frames.push(data);
    controller.abort();
  });
  assert.deepEqual(statuses,['subscribed','closed']);
  assert.equal(frames[0].transport,'REST polling');
  assert.equal(frames[0].ticks[0].time,tickTime);
  assert.equal(frames[0].ticks[0].bidQuantity,2);
  assert.equal(diagnostics.endpoints['/market_data/trade_history'].httpStatus,200);
  assert.match(diagnostics.wsError,/ENETUNREACH/);
});

test('Five-minute trend confirmation excludes partial buckets and missing minute bars',()=>{
  const bars=Array.from({length:105},(_,i)=>({time:now-(105-i)*60000,close:100+i}));
  assert.equal(fiveMinuteTrend(bars,now).state,'BULLISH');
  const missing=bars.filter((_,i)=>i!==102);
  assert.equal(fiveMinuteTrend(missing,now).state,'WARMING UP');
  assert.equal(fiveMinuteTrend([...bars,{time:now,close:1}],now+60000).state,'BULLISH');
});

test('One-second scans, warm-up, immediate START, subsequent fill and protective exit after STOP',()=>{
  const ledger=new Ledger(':memory:');
  ledger.state.settings.allocationPct=50;
  const agent=new Agent(ledger,undefined,[{approved:true,symbol:'BTC',strategy:'EMA trend following',mode:'BALANCED',allocationPct:50}]);
  agent.instruments.set(instrument.key,instrument);
  agent.feed={connected:true,provider:'CoinDCX',label:'CoinDCX INR spot'};
  const bars=Array.from({length:345},(_,i)=>{
    const close=4700000+i*770+Math.max(0,i-330)**2*140;
    return {time:now-(345-i)*60000,open:close-400,high:close+300,low:close-500,close,volume:i===344?0.02:0.01};
  });
  ledger.storeBars(instrument.key,bars.slice(-60).map(b=>({...b,source:agent.feed.label})),now);
  agent.frame(frame(now),now);
  agent.cycle(now);
  assert.match(agent.snapshot(now).opportunities[0].entryStatus,/21 complete 5-minute/);
  ledger.storeBars(instrument.key,bars.map(b=>({...b,source:agent.feed.label})),now);
  agent.cycle(now+1000);
  const warmed=agent.snapshot(now+1000);
  assert.equal(warmed.scanCycles,2);
  assert.equal(warmed.opportunities[0].trend,'BULLISH');
  assert.equal(warmed.scanDiagnostics.valid,1);
  assert.equal(warmed.opportunities[0].strategy,'EMA trend following');
  assert.equal(warmed.opportunities[0].eligible,true,warmed.opportunities[0].entryStatus);
  ledger.state.settings.allocationPct=1;
  agent.monitor(now+1000,true);
  const blocked=agent.snapshot(now+1000).scanDiagnostics;
  assert.equal(blocked.counts.minimum_order,1);
  assert.ok(blocked.pairs[0].minimum.amount>100);
  assert.equal(blocked.valid,0);
  ledger.state.settings.allocationPct=50;
  assert.equal(ledger.state.orders.length,0);
  agent.control('START',now+1100);
  assert.equal(ledger.state.startedTradingAt,now+1100);
  assert.equal(ledger.state.orders[0].status,'PENDING');
  agent.frame(frame(now+1200,5100000),now+1200);
  assert.equal(ledger.state.orders[0].status,'PENDING');
  agent.frame(frame(now+2000),now+2000);
  assert.equal(ledger.state.orders[0].status,'FILLED');
  agent.control('STOP',now+2100);
  assert.equal(ledger.state.stoppedTradingAt,now+2100);
  agent.frame(frame(now+3000,4935000),now+3000);
  assert.equal(ledger.state.orders.at(-1).side,'SELL');
  agent.frame(frame(now+4000,4935000),now+4000);
  agent.cycle(now+4000);
  const closed=agent.snapshot(now+4000);
  assert.equal(closed.monitoring,'ACTIVE');
  assert.equal(closed.tradeCount,1);
  assert.equal(closed.lastTradeAt,now+4000);
  assert.ok(closed.wallet.realized<0);
  assert.equal(closed.positions.length,0);
  ledger.verify();
  ledger.db.close();
});

test('Default sizing uses current marked equity and refuses to increase the allocation',()=>{
  const ledger=new Ledger(':memory:');
  assert.equal(ledger.allocation(now),10);
  ledger.state.cash=985.26;
  assert.equal(ledger.allocation(now),9.85);
  assert.match(ledger.assessEntry(frame(now).ticks[0],instrument,now).reason,/MINIMUM ORDER VALUE NOT MET/);
  assert.equal(ledger.state.orders.length,0);
  for (const [equity,expected] of [[1200,12],[2000,20]]) {
    ledger.state.cash=equity;
    assert.equal(ledger.allocation(now),expected);
  }
  ledger.db.close();
});

test('Daily limits default empty, trigger protective exits, and expire at midnight IST',()=>{
  const ledger=new Ledger(':memory:');
  const agent=new Agent(ledger);
  ledger.state.settings.allocationPct=50;
  agent.instruments.set(instrument.key,instrument);
  agent.feed={connected:true,provider:'CoinDCX',label:'CoinDCX INR spot'};
  assert.equal(ledger.dailyLimits(now).loss,null);
  agent.frame(frame(now),now);
  agent.control('START',now);
  ledger.submit(agent.ticks.get(instrument.key),instrument,'Trend following',now);
  agent.frame(frame(now+1000),now+1000);
  assert.equal(ledger.state.orders[0].status,'FILLED');
  ledger.state.dailyLimits={day:ledger.dailyLimits(now).day,profit:null,loss:1};
  agent.trade(now+1000);
  assert.equal(ledger.state.mode,'RISK PAUSED');
  assert.equal(ledger.state.positions[instrument.key].pendingExit,'Daily loss limit reached.');
  agent.frame(frame(now+2000),now+2000);
  agent.frame(frame(now+3000),now+3000);
  const balance=ledger.state.cash;
  assert.equal(ledger.state.orders.at(-1).status,'FILLED');
  const midnight=Date.parse('2026-12-06T18:30:00Z');
  agent.cycle(midnight);
  assert.equal(ledger.dailyLimits(midnight).loss,null);
  assert.equal(ledger.state.cash,balance);
  assert.equal(ledger.state.mode,'RISK PAUSED');
  ledger.verify();
  ledger.db.close();
});

test('Liquidity ranking selects up to 50 active INR markets and retains a held pair',async()=>{
  const rows=Array.from({length:53},(_,i)=>({pair:'I-TEST'+i+'_INR',coindcx_name:'TEST'+i+'INR',base_currency_short_name:'INR',
    target_currency_short_name:'TEST'+i,status:i===52?'inactive':'active',min_quantity:1,step:1,min_notional:100}));
  const provider=new CoinDCX(new AbortController().signal,async(url)=>Response.json(url.endsWith('ticker')
    ? rows.map((r,i)=>({market:r.coindcx_name,volume:i+1,last_price:10})) : rows));
  const result=await provider.discover([],{limit:50,required:['COINDCX:TEST0']});
  assert.equal(result.length,50);
  assert.equal(result[0].symbol,'TEST0');
  assert.equal(result[1].symbol,'TEST51');
  assert.ok(result.every(row=>row.symbol!=='TEST52'));
});
