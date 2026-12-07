import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import protobuf from 'protobufjs';
import { Agent } from '../server/agent.mjs';
import { Ledger, charges, dayOf } from '../server/ledger.mjs';
import { Upstox, decodeFrame } from '../server/upstox.mjs';
import { analyze, strategies } from '../server/strategy.mjs';

const now = Date.parse('2026-12-07T05:35:00Z');
const instrument = { key:'NSE_EQ|TEST', exchange:'NSE', segment:'NSE_EQ', symbol:'TEST' };
const tick = (time, price=100) => ({ key:instrument.key, time, feedTime:time, price, bid:price-.04, ask:price+.04,
  bidQuantity:100, askQuantity:100, live:true, lastQuantity:100, bars:[] });
const session = { exchange:'NSE', start:now-3600000, end:now+3600000 };
const mode = ledger => {
  ledger.state.settings.allocationPct=50;
  ledger.command('RUNNING',now);
};
function enter(ledger) {
  mode(ledger);
  assert.match(ledger.submit(tick(now),instrument,'VWAP momentum',now),/pending/);
  ledger.tick(tick(now+1000),instrument,session,now+1000);
  assert.equal(ledger.state.orders.at(-1).status,'FILLED');
}
test('New wallet, stale/same tick and insufficient depth cannot fill, then fill and settle',()=>{
  const ledger = new Ledger(':memory:');
  assert.equal(ledger.wallet(now).cash,1000);
  mode(ledger);
  ledger.submit(tick(now),instrument,strategies[0],now);
  ledger.tick(tick(now),instrument,session,now);
  ledger.tick(tick(now+1),instrument,session,now+20000);
  ledger.tick({...tick(now+2),askQuantity:0},instrument,session,now+2);
  assert.equal(ledger.state.orders[0].status,'PENDING');
  ledger.tick(tick(now+1000),instrument,session,now+1000);
  const position = ledger.state.positions[instrument.key];
  assert.ok(position.qty === 4);
  assert.equal(ledger.state.cash,1000-position.entry*position.qty-position.entryFee);
  assert.equal(position.entryFee,charges(position.entry*position.qty,'BUY','NSE'));
  ledger.command('STOPPED',now+1500);
  ledger.tick(tick(now+2000,104),instrument,session,now+2000);
  assert.equal(ledger.state.orders.at(-1).status,'PENDING');
  ledger.tick(tick(now+3000,104),instrument,session,now+3000);
  assert.equal(ledger.state.orders.at(-1).status,'FILLED');
  assert.ok(ledger.wallet(now+3000).realized > 0);
  assert.equal(ledger.wallet(now+3000).all,ledger.wallet(now+3000).realized);
  ledger.verify();
});
test('Unaffordable orders, position duplication and daily risk limits',()=>{
  const ledger = new Ledger(':memory:');
  ledger.state.dailyLimits={day:dayOf(now),profit:null,loss:30};
  mode(ledger);
  assert.match(ledger.submit(tick(now,700),instrument,strategies[0],now),/Whole-share/);
  assert.equal(ledger.state.orders.at(-1).status,'REJECTED');
  assert.equal(ledger.state.cash,1000);
  enter(ledger);
  assert.match(ledger.submit(tick(now+3000),instrument,strategies[0],now+3000),/already exists/);
  ledger.tick(tick(now+4000,80),instrument,session,now+4000);
  assert.match(ledger.risk(now+4000),/daily loss/i);
  const agent = new Agent(ledger);
  agent.cycle(now+4000);
  assert.equal(ledger.state.mode,'RISK PAUSED');
});
test('Disconnected controls, emergency pending exits, SQLite reconciliation and reset archive',()=>{
  const path = mkdtempSync(join(tmpdir(),'tradeguard-'));
  let ledger;
  try {
    const db = join(path,'test.sqlite');
    ledger = new Ledger(db);
    const agent = new Agent(ledger);
    assert.throws(()=>agent.control('START',now),/disconnected/);
    agent.control('SCAN',now);
    assert.equal(ledger.state.mode,'SCAN ONLY');
    agent.control('STOP',now);
    enter(ledger);
    agent.control('EMERGENCY',now+2000);
    assert.equal(ledger.state.positions[instrument.key].pendingExit,'Emergency stop');
    assert.equal(ledger.state.trades.length,0);
    const cash = ledger.state.cash;
    ledger.db.close();
    ledger = new Ledger(db);
    assert.equal(ledger.state.cash,cash);
    assert.equal(ledger.state.mode,'EMERGENCY');
    ledger.tick(tick(now+3000),instrument,session,now+3000);
    ledger.tick(tick(now+4000),instrument,session,now+4000);
    assert.equal(ledger.state.trades.length,1);
    ledger.verify();
    ledger.reset(now+5000);
    assert.equal(ledger.state.cash,1000);
    assert.equal(ledger.state.orders.length,0);
    assert.equal(ledger.db.prepare('SELECT count(*) AS count FROM archive').get().count,1);
  } finally {
    ledger?.db.close();
    rmSync(path,{recursive:true,force:true});
  }
});
test('Completed OHLCV only and deterministic strategy signals',()=>{
  const ledger = new Ledger(':memory:');
  const bars = Array.from({length:60},(_,i)=>({ time:now-(60-i)*60000, open:100+i*.04,
    low:99.98+i*.04, high:100.04+i*.04, close:100.02+i*.04, volume:1000 }));
  ledger.storeBars(instrument.key,[...bars,{ ...bars.at(-1), time:now, close:999 }],now);
  const completed = ledger.candles(instrument.key,now);
  assert.equal(completed.length,60);
  const decision = analyze(completed,tick(now),['Trend following','Support and resistance breakout'],dayOf);
  assert.equal(decision.action,'BUY');
  assert.ok(decision.indicators.ema50 > 100);
  assert.ok(decision.indicators.vwap > 100);
  assert.equal(analyze(completed,tick(now),[],dayOf).action,'HOLD');
});
test('V3 binary decoding preserves timestamps, depth and actual bars',()=>{
  const schema = protobuf.parse(readFileSync(new URL('../server/market.proto',import.meta.url),'utf8')).root.lookupType('FeedResponse');
  const feeds = { [instrument.key]: { fullFeed:{ marketFF:{ ltpc:{ltp:100,ltt:now,ltq:2,cp:99},
    marketLevel:{bidAskQuote:[{bidQ:12,bidP:99.95,askQ:14,askP:100.05}]},
    marketOHLC:{ohlc:[{interval:'I1',ts:now-60000,open:99,high:101,low:98,close:100,vol:500}]},vtt:5000 } } } };
  const result = decodeFrame(schema.encode({ type:1, feeds, currentTs:now+1, marketInfo:{segmentStatus:{NSE_EQ:2}} }).finish());
  assert.equal(result.segments.NSE_EQ,2);
  assert.equal(result.ticks[0].time,now);
  assert.equal(result.ticks[0].askQuantity,14);
  assert.equal(result.ticks[0].bars[0].volume,500);
});
test('Provider REST uses read-only lookups and reports expired credentials',async()=>{
  const calls = [];
  const provider = new Upstox('fixture',new AbortController().signal, async (url, options)=>{
    calls.push([new URL(url).pathname,options.method ?? 'GET']);
    if (url.includes('holidays')) return new Response(null,{status:401});
    return Response.json({status:'success',data:{candles:[]}});
  });
  await provider.history(instrument.key,'2026-12-01','2026-12-06');
  await assert.rejects(provider.holidays(),{auth:true});
  assert.deepEqual(calls,[
    ['/v3/historical-candle/NSE_EQ%7CTEST/minutes/1/2026-12-06/2026-12-01','GET'],
    ['/v3/historical-candle/intraday/NSE_EQ%7CTEST/minutes/1','GET'], ['/v2/market/holidays','GET']
  ]);
});
test('Agent reconnects after stream loss and clears live status',async()=>{
  const ledger = new Ledger(':memory:');
  let attempts = 0;
  let subscribed, retry;
  const second = new Promise(resolve=>{retry=resolve;});
  const agent = new Agent(ledger,(_,signal)=>({
    holidays:async()=>[], sessions:async()=>[], discover:async()=>[instrument],history:async()=>[],
    stream:async(keys,status)=>{
      assert.deepEqual(keys,[instrument.key]);
      status('subscribed');
      subscribed = agent.feed.connected;
      if (++attempts === 1) { status('closed'); throw new Error('Disconnected fixture'); }
      retry();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }
  }));
  agent.connect('fixture');
  await second;
  assert.equal(attempts,2);
  assert.equal(subscribed,true);
  agent.connection.abort();
  ledger.db.close();
});
