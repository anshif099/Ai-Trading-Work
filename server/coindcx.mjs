import { setTimeout as delay } from 'node:timers/promises';
import { io } from 'socket.io-client';

export const cryptoUniverse = ['COINDCX:BTC','COINDCX:ETH','COINDCX:SOL','COINDCX:XRP','COINDCX:DOGE'];
export const cryptoPairLimit = 50;
const api = 'https://api.coindcx.com';
const unpack = packet => typeof packet?.data === 'string' ? JSON.parse(packet.data) : packet?.data ?? packet;
const recent = (time,now) => time > 0 && time <= now + 3000 && now - time <= 15000;

function topLevel(values, descending) {
  return Object.entries(values ?? {}).map(([price,qty])=>[Number(price),Number(qty)])
    .filter(([price,qty])=>Number.isFinite(price) && Number.isFinite(qty) && price>0 && qty>0)
    .sort((a,b)=>descending ? b[0]-a[0] : a[0]-b[0])[0] ?? [];
}
function errorText(error) {
  const code = error.cause?.code ?? error.code;
  return error.message + (code ? ' ('+code+')' : '');
}

export class CoinDCX {
  name = 'CoinDCX INR spot';
  transport = 'Connecting';
  constructor(signal, request = fetch, socketFactory = io) {
    this.signal = signal;
    this.request = request;
    this.socketFactory = socketFactory;
    this.endpoints = {};
    this.retryAt = 0;
    this.nextRequest = 0;
  }
  diagnostics = () => {};
  async json(path, params) {
    const url = new URL(path,api);
    if (params) url.search = new URLSearchParams(params).toString();
    // The public documentation does not publish a numeric market-data quota.
    // Share a conservative four-request/s start budget across every REST route.
    const slot = Math.max(this.nextRequest,Date.now());
    this.nextRequest = slot+250;
    if (slot>Date.now()) await delay(slot-Date.now(),null,{signal:this.signal});
    if (Date.now() < this.retryAt) {
      throw Object.assign(new Error('CoinDCX HTTP 429 backoff is active.'),{retryAt:this.retryAt});
    }
    try {
      const response = await this.request(url.href,{ signal:AbortSignal.any([this.signal,AbortSignal.timeout(8000)]),
        redirect:'error',cache:'no-store' });
      this.reportEndpoint(path,response.status,response.ok?'OK':response.statusText);
      if (response.status === 429) {
        const retry = response.headers.get('retry-after');
        const wait = retry && Number.isFinite(Number(retry)) ? Number(retry)*1000 : retry ? Date.parse(retry)-Date.now() : 0;
        this.retryAt = Date.now() + Math.max(Number.isFinite(wait)?wait:0,30000);
      }
      if (!response.ok) {
        throw Object.assign(new Error(path+' returned HTTP '+response.status+' '+response.statusText),
          { status:response.status,retryAt:this.retryAt });
      }
      return await response.json();
    } catch (error) {
      if (!error.status && !this.signal.aborted) this.reportEndpoint(path,null,errorText(error));
      throw error;
    }
  }
  reportEndpoint(path,httpStatus,message) {
    this.endpoints[path] = { httpStatus,message,time:Date.now() };
    this.diagnostics({ endpoints:{...this.endpoints} });
  }
  async discover(names, {limit, required = []} = {}) {
    const [rows,tickers] = await Promise.all([
      this.json('/exchange/v1/markets_details'),
      limit ? this.json('/exchange/ticker') : null
    ]);
    if (!Array.isArray(rows)) throw new Error('CoinDCX returned an invalid market list.');
    const markets = rows.filter(row=>row.base_currency_short_name==='INR' && row.status==='active' &&
      row.pair && Number(row.step)>0 && Number(row.min_notional)>0 && Number(row.min_quantity)>0);
    const found = new Map(markets.map(row=>[row.target_currency_short_name,row]));
    if (limit) {
      if (!Array.isArray(tickers)) throw new Error('CoinDCX returned invalid 24-hour liquidity data.');
      const turnover=new Map(tickers.flatMap(t=>{
        const value=Number(t.volume)*Number(t.last_price);
        return Number.isFinite(value) && value>0 ? [[t.market,value]] : [];
      }));
      const ranked=markets.filter(row=>turnover.has(row.coindcx_name))
        .sort((a,b)=>turnover.get(b.coindcx_name)-turnover.get(a.coindcx_name))
        .map(row=>'COINDCX:'+row.target_currency_short_name);
      names=[...new Set([...required,...ranked])].slice(0,limit);
    }
    const missing = [];
    this.instruments = names.flatMap(name=>{
      const symbol=name.split(':')[1], row=found.get(symbol);
      if (!row) { missing.push(symbol+'/INR'); return []; }
      return [{ key:row.pair,symbol,exchange:'COINDCX',segment:'COINDCX_SPOT',marketType:'crypto',
        quoteCurrency:'INR',quantityStep:Number(row.step),minQuantity:Number(row.min_quantity),
        minNotional:Number(row.min_notional),feedSymbol:row.coindcx_name }];
    });
    if (!this.instruments.length) throw new Error('No active INR spot pairs were returned for the watchlist.');
    this.diagnostics({ missingPairs:missing });
    return this.instruments;
  }
  async history(key,from,to,backfill = true) {
    const rows = await this.json('/market_data/candles',{pair:key,interval:'1m',limit:backfill?'600':'10'});
    if (!Array.isArray(rows)) throw new Error('CoinDCX returned invalid candle data.');
    return rows.map(row=>({time:Number(row.time),open:Number(row.open),high:Number(row.high),
      low:Number(row.low),close:Number(row.close),volume:Number(row.volume)}));
  }
  async book(key) {
    const row=await this.json('/market_data/orderbook',{pair:key,depth:'1'});
    return {time:Number(row.timestamp),bids:row.bids,asks:row.asks};
  }
  async trades(key) {
    const rows=await this.json('/market_data/trade_history',{pair:key,limit:'5'});
    if (!Array.isArray(rows)) throw new Error('CoinDCX returned invalid recent trades for '+key+'.');
    return rows.sort((a,b)=>Number(b.T)-Number(a.T));
  }
  async stream(keys,onStatus,onFrame) {
    if (this.signal.aborted) return;
    const aliases = new Map(this.instruments.flatMap(row=>[[row.key,row.key],[row.feedSymbol,row.key]]));
    const books = new Map(), lastTrades = new Map();
    const subscriptions=Object.fromEntries(keys.map(key=>[key,{}]));
    const lastPolled=new Map();
    const publish=()=>this.diagnostics({subscriptions});
    publish();
    let socket, attempts=0, lastSocketTrade=0, ready=false, nextSocketAttempt=0, socketOpened=0;
    const setReady=()=>{
      if (!ready) { ready=true; onStatus('subscribed'); }
    };
    const storeBook=(key,book)=>{
      if (book.time>(books.get(key)?.time ?? 0)) books.set(key,book);
    };
    const sendTrade=(key,trade,transport)=>{
      const time=Number(trade?.T), price=Number(trade?.p), size=Number(trade?.q);
      if (this.signal.aborted || !key || !Number.isFinite(time) || time<=0 || !Number.isFinite(price) ||
          price<=0 || !Number.isFinite(size) || size<=0) return false;
      const signature=[time,price,size,Boolean(trade.m)].join(':');
      const previous=lastTrades.get(key);
      if (previous && (previous.time>time || previous.signature===signature)) return false;
      if (time>Date.now()+3000) {
        this.diagnostics({ priceError:'Exchange timestamp is more than 3 seconds ahead of the local clock.' });
        return false;
      }
      lastTrades.set(key,{time,signature});
      const book=books.get(key);
      const freshBook=book && book.time<=Date.now()+3000 && Math.abs(time-book.time)<=10000;
      const [bid,bidQuantity]=topLevel(freshBook?book.bids:null,true);
      const [ask,askQuantity]=topLevel(freshBook?book.asks:null,false);
      setReady();
      onFrame({time,live:true,transport,ticks:[{key,time,price,lastQuantity:size,bid,bidQuantity,ask,askQuantity,bars:[]}]});
      return true;
    };
    const connectSocket=()=>{
      if (attempts) this.diagnostics({ reconnections:attempts });
      attempts++;
      lastSocketTrade=0;
      this.diagnostics({ websocket:'CONNECTING' });
      const current=this.socketFactory('wss://stream-spot.coindcx.com',{
        transports:['websocket'],reconnection:false,timeout:10000,autoConnect:false
      });
      socket=current;
      const lost=message=>{
        if (socket!==current || this.signal.aborted) return;
        socket=null; lastSocketTrade=0;
        nextSocketAttempt=Date.now()+Math.min(60000,5000*2**Math.min(attempts-1,4));
        this.diagnostics({ websocket:'RETRYING',wsError:message });
        current.disconnect();
      };
      current.on('connect_error',error=>lost('WebSocket handshake: '+errorText(error)));
      current.on('disconnect',reason=>lost('WebSocket disconnected: '+reason));
      current.on('connect',()=>{
        socketOpened=Date.now();
        this.diagnostics({ websocket:'CONNECTED',wsError:'' });
        for (const key of keys) {
          subscriptions[key].requested=socketOpened;
          for (const suffix of ['@trades','@orderbook@20','_1m']) current.emit('join',{channelName:key+suffix});
        }
      });
      current.on('candlestick',packet=>{
        if (socket!==current) return;
        let data;
        try { data=unpack(packet); } catch { return; }
        const key=aliases.get(data?.s) ?? aliases.get(data?.channel?.replace(/_1m$/,''));
        if (!key || data.i!=='1m' || data.x!==true) return;
        subscriptions[key].candle=Date.now();
        onFrame({time:Number(data.eT)||Date.now(),ticks:[],closedBars:[{key,
          time:Number(data.t),open:Number(data.o),high:Number(data.h),low:Number(data.l),close:Number(data.c),volume:Number(data.v)}]});
      });
      current.on('depth-snapshot',packet=>{
        try {
          const data=unpack(packet),key=aliases.get(data?.s);
          if (socket===current && key) {
            subscriptions[key].book=Date.now();
            storeBook(key,{time:Number(data.ts),bids:data.bids,asks:data.asks});
          }
        } catch { /* Ignore malformed public book messages. */ }
      });
      current.on('new-trade',packet=>{
        if (socket!==current) return;
        let data;
        try { data=unpack(packet); } catch { return; }
        for (const trade of Array.isArray(data)?data:[data]) {
          const key=aliases.get(trade?.s);
          if (key && Number(trade.T)>0 && Number(trade.p)>0 && Number(trade.q)>0) subscriptions[key].trade=Date.now();
          if (key && recent(Number(trade.T),Date.now()) && Number(trade.p)>0 && Number(trade.q)>0) {
            lastSocketTrade=Date.now();
            this.diagnostics({ websocket:'STREAMING',wsError:'' });
          }
          sendTrade(key,trade,'WebSocket');
        }
      });
      current.connect();
    };
    const abort=()=>{const current=socket;socket=null;current?.disconnect();};
    this.signal.addEventListener('abort',abort,{once:true});
    let nextPoll=0;
    try {
      while (!this.signal.aborted) {
        const now=Date.now();
        if (socket?.connected && now-(lastSocketTrade||socketOpened)>30000) {
          const current=socket; socket=null; lastSocketTrade=0;
          current.disconnect();
          nextSocketAttempt=now+5000;
          this.diagnostics({ websocket:'RETRYING',wsError:'No fresh WebSocket trades for 30 seconds.' });
        }
        if (!socket && now>=nextSocketAttempt) connectSocket();
        if (now>=nextPoll && now>=this.retryAt) {
          const fallback=!lastSocketTrade || now-lastSocketTrade>12000;
          const rotated=[...keys].sort((a,b)=>(lastPolled.get(a)??0)-(lastPolled.get(b)??0));
          const marketKeys=rotated.filter(key=>fallback||now-(lastTrades.get(key)?.time??0)>12000).slice(0,4);
          for (const key of marketKeys) lastPolled.set(key,now);
          const bookKeys=[...marketKeys,...keys.filter(key=>now-(lastTrades.get(key)?.time??0)<12000)]
            .filter(key=>now-(books.get(key)?.time??0)>7000);
          const booked=await Promise.allSettled([...new Set(bookKeys)].slice(0,4)
            .map(async key=>storeBook(key,await this.book(key))));
          if (this.signal.aborted) break;
          if (booked.length) {
            const error=booked.find(result=>result.status==='rejected')?.reason;
            this.diagnostics({ bookError:error ? errorText(error) : '' });
          }
          const rows=await Promise.allSettled(marketKeys.map(async key=>({key,rows:await this.trades(key)})));
          if (this.signal.aborted) break;
          const success=rows.filter(result=>result.status==='fulfilled');
          const problem=rows.find(result=>result.status==='rejected');
          if (rows.length) {
            const message=problem ? errorText(problem.reason) : success.some(result=>result.value.rows.length) ? '' : 'CoinDCX returned no recent trades.';
            this.diagnostics({ restError:message });
            if (!success.length && fallback && ready) { ready=false; onStatus('closed'); }
          }
          for (const result of success) {
            const {key,rows:trades}=result.value;
            if (trades.length) {
              subscriptions[key].restTrade=Number(trades[0].T);
              const sub=subscriptions[key];
              if (socket?.connected && recent(sub.restTrade,now)&&now-(sub.trade??0)>45000&&now-(sub.tradeRequested??sub.requested)>45000) {
                sub.tradeRequested=now;
                socket.emit('join',{channelName:key+'@trades'});
              }
              sendTrade(key,trades[0],'REST polling');
            }
          }
          nextPoll=now+4000;
        }
        await delay(1000,null,{signal:this.signal}).catch(()=>{});
      }
    } finally {
      abort();
      this.signal.removeEventListener('abort',abort);
      onStatus('closed');
    }
  }
}
