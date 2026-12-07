import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../server/agent.mjs';
import { Ledger, dayOf } from '../server/ledger.mjs';
import { SmartAPI, Fyers, marketTimestamp } from '../server/providers.mjs';
import { widgetPage, widgetCsp } from '../server/widgets.mjs';

const now = Date.parse('2026-12-07T05:35:00Z');
const instrument = { key:'NSE:TEST', symbol:'TEST', exchange:'NSE', segment:'NSE_EQ' };
const frame = time => ({ time,live:true,segments:{NSE_EQ:2},ticks:[
  { key:instrument.key,time,price:102.38,bid:102.34,ask:102.42,bidQuantity:80,askQuantity:80,
    lastQuantity:60,change:2.38,volume:60000,bars:[] }
] });
const candles = Array.from({length:60},(_,i)=>({ time:now-(60-i)*60000,open:100+i*.04,
  low:99.98+i*.04,high:100.04+i*.04,close:100.02+i*.04,volume:1000 }));

test('Market scanner runs while stopped, emits opportunities, and Start enables eligible paper entries',()=>{
  const ledger = new Ledger(':memory:');
  ledger.state.settings.marketMode='equities';
  ledger.state.settings.allocationPct=50;
  ledger.state.settings.universe = ['NSE:TEST'];
  ledger.state.settings.autoScan = false;
  const agent = new Agent(ledger);
  agent.feed = { connected:true,provider:'Upstox',label:'Upstox V3' };
  agent.calendarDay = dayOf(now);
  agent.sessions = [{exchange:'NSE',start:now-3600000,end:now+3600000}];
  agent.instruments.set(instrument.key,instrument);
  ledger.storeBars(instrument.key,candles,now);
  agent.frame(frame(now),now);
  agent.cycle(now);
  assert.equal(agent.snapshot(now).monitoring,'ACTIVE');
  assert.equal(ledger.state.signals.at(-1).action,'BUY');
  assert.equal(ledger.state.orders.length,0);
  agent.control('START',now);
  assert.equal(ledger.state.orders.at(-1).status,'PENDING');
  agent.control('STOP',now+1000);
  assert.equal(ledger.state.orders.at(-1).status,'CANCELLED');
  agent.frame(frame(now+2000),now+2000);
  agent.trade(now+2000);
  assert.equal(ledger.state.orders.length,1);
  agent.control('EMERGENCY',now+3000);
  ledger.storeBars(instrument.key,[{ ...candles.at(-1),time:now }],now+60000);
  agent.frame(frame(now+61000),now+61000);
  agent.cycle(now+61000);
  assert.ok(ledger.state.signals.length>1);
  assert.equal(ledger.state.orders.length,1);
  assert.equal(agent.snapshot(now+61000).monitoring,'ACTIVE');
  ledger.db.close();
});

test('Market closure and provider loss preserve genuine marks and gate execution',()=>{
  const ledger = new Ledger(':memory:');
  ledger.state.settings.marketMode='equities';
  const agent = new Agent(ledger);
  agent.feed = { connected:true,provider:'Upstox',label:'Upstox V3' };
  agent.calendarDay = dayOf(now);
  agent.sessions = [
    {exchange:'NSE',start:now-3600000,end:now+1000},
    {exchange:'NSE',start:now+86400000,end:now+90000000}
  ];
  agent.instruments.set(instrument.key,instrument);
  agent.frame(frame(now),now);
  const closed = agent.snapshot(now+2000);
  assert.equal(closed.market,'MARKET CLOSED');
  assert.equal(closed.next.start,now+86400000);
  assert.throws(()=>agent.control('START',now+2000),/Market closed/);
  agent.connect(null);
  const disconnected = agent.snapshot(now+2000);
  assert.equal(disconnected.instruments[0].price,102.38);
  assert.equal(disconnected.instruments[0].source,'Upstox V3');
  assert.equal(disconnected.feed.health,'DATA DISCONNECTED');
  assert.equal(agent.snapshot(Date.parse('2026-12-25T06:00:00Z')).market,'MARKET CLOSED');
  ledger.db.close();
});

test('SmartAPI translates time, price and depth using only market-data routes',async()=>{
  const requested = [];
  const feed = new SmartAPI({ token:'fixture',apiKey:'fixture',publicIp:'192.0.2.1' },new AbortController().signal,async (url,options)=>{
    requested.push(new URL(url).pathname);
    assert.equal(options.headers.Authorization,'Bearer fixture');
    return Response.json({status:true,data:{fetched:[{
      exchange:'NSE',symbolToken:'42',ltp:123.50,exchFeedTime:'07-Dec-2026 11:05:01',
      exchTradeTime:'07-Dec-2026 11:05:00',lastTradeQty:10,tradeVolume:1000,
      depth:{buy:[{price:123.45,quantity:25}],sell:[{price:123.55,quantity:30}]}
    }]}});
  });
  const [quote] = await feed.quotes(['NSE|42']);
  assert.equal(quote.time,now+1000);
  assert.equal(quote.ticks[0].time,now);
  assert.equal(quote.ticks[0].askQuantity,30);
  assert.equal(quote.ticks[0].key,'NSE|42');
  assert.deepEqual(requested,['/rest/secure/angelbroking/market/v1/quote/']);
});

test('FYERS requires an open NORMAL market and uses the exchange last trade timestamp',async()=>{
  const requested = [];
  const key = 'NSE:TEST-EQ';
  const feed = new Fyers({token:'fixture',appId:'APP-100'},new AbortController().signal,async (url,options)=>{
    const { pathname } = new URL(url);
    requested.push(pathname);
    assert.equal(options.headers.Authorization,'APP-100:fixture');
    if (pathname.endsWith('marketStatus')) return Response.json({code:200,
      marketStatus:[{exchange:10,segment:10,market_type:'NORMAL',status:'OPEN'}]});
    return Response.json({s:'ok',d:{[key]:{ltp:100,ltq:10,ltt:now/1000,v:1000,bids:[{price:99.95,volume:20}],ask:[{price:100.05,volume:30}]}}});
  });
  const { value } = await feed.updates([key]).next();
  assert.equal(value.segments.NSE_EQ,2);
  assert.equal(value.segments.BSE_EQ,3);
  assert.equal(value.ticks[0].time,now);
  assert.equal(value.ticks[0].askQuantity,30);
  assert.deepEqual(requested,['/data/marketStatus','/data/depth']);
  assert.equal(marketTimestamp('2026-12-07T11:05:00+05:30'),now);
});

test('Widget documents use official hosts and correctly scope the shared symbol and watchlist',()=>{
  const params = new URLSearchParams({symbol:'NSE:M&M',watchlist:'BSE:SENSEX,NSE:M&M'});
  for (const name of ['chart','tape','technical','overview','symbol','screener','heatmap']) {
    const html = widgetPage(name,params);
    assert.match(html,/s3\.tradingview\.com\/external-embedding\/embed-widget-/);
    assert.doesNotMatch(html,/\/api\//);
  }
  assert.match(widgetPage('chart',params),/"symbol":"NSE:M&M"/);
  assert.match(widgetPage('tape',params),/BANK NIFTY/);
  assert.match(widgetPage('chart',new URLSearchParams({symbol:'<script>'})),/"symbol":"NSE:NIFTY"/);
  assert.ok(widgetCsp('http://127.0.0.1:8787').includes('frame-ancestors http://127.0.0.1:8787'));
});
