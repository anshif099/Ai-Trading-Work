import { networkInterfaces } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Upstox } from './upstox.mjs';
import { dayOf } from './ledger.mjs';
import { CoinDCX } from './coindcx.mjs';

export const providerNames = ['None','Upstox','Angel One','FYERS'];
export const createProvider = (credential, signal, name = 'Upstox') => {
  if (name === 'CoinDCX') return new CoinDCX(signal);
  if (name === 'Angel One') return new SmartAPI(credential,signal);
  if (name === 'FYERS') return new Fyers(credential,signal);
  return new Upstox(credential.token ?? credential,signal);
};
const authError = () => Object.assign(new Error('Provider credential rejected or expired. Replace it in Connection setup.'),{ auth:true });
const asNumber = value => Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : undefined;
const monthNames = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
export function marketTimestamp(value) {
  if (typeof value === 'number' || /^\d+$/.test(value)) {
    const n = Number(value);
    return n > 1e12 ? n : n * 1000;
  }
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{2})-([A-Za-z]{3})-(\d{4})[ T](\d{2}:\d{2}:\d{2})$/.exec(value.trim());
  if (parts) {
    const month = monthNames.indexOf(parts[2].toLowerCase()) + 1;
    if (!month) return undefined;
    return Date.parse(parts[3]+'-'+String(month).padStart(2,'0')+'-'+parts[1]+'T'+parts[4]+'+05:30');
  }
  return /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value)
    : /^\d{4}-\d{2}-\d{2}[ T]\d{2}:/.test(value) ? Date.parse(value.replace(' ','T')+'+05:30') : undefined;
}
function instrumentList(names, rows) {
  const found = new Map(rows.map(row => [row.exchange+':'+row.symbol,row]));
  const missing = names.filter(name => !found.has(name));
  if (missing.length) throw new Error('Cash equities not found: ' + missing.join(', '));
  return names.map(name => found.get(name));
}
function bar([time,open,high,low,close,volume]) {
  return { time: marketTimestamp(time), open, high, low, close, volume };
}
const getDepth = (row, buy, sell) => ({
  bid: asNumber(buy?.price), ask: asNumber(sell?.price),
  bidQuantity: asNumber(buy?.quantity ?? buy?.volume), askQuantity: asNumber(sell?.quantity ?? sell?.volume),
  price: asNumber(row.ltp)
});

class SnapshotFeed {
  transport = 'HTTPS snapshots';
  constructor(credential, signal, request = fetch) {
    this.credential = credential;
    this.signal = signal;
    this.request = request;
  }
  async fetchJson(url, options = {}) {
    const response = await this.request(url,{ ...options, redirect:'error',
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(12000)]) });
    if ([401,403].includes(response.status)) throw authError();
    if (!response.ok) throw new Error(this.name + ' HTTP ' + response.status);
    return response.json();
  }
  async stream(keys,onStatus,onFrame) {
    let first = true;
    try {
      while (!this.signal.aborted) {
        for await (const frame of this.updates(keys)) {
          if (this.signal.aborted) return;
          if (first && frame.ticks.length) { onStatus('subscribed'); first = false; }
          onFrame(frame);
        }
        await delay(onStatus('check') ? this.interval : 30000,null,{signal:this.signal});
      }
    } catch (error) {
      if (!this.signal.aborted) throw error;
    } finally {
      onStatus('closed');
    }
  }
  async *updates(keys) { yield* await this.quotes(keys); }
}

export class SmartAPI extends SnapshotFeed {
  name = 'Angel One SmartAPI';
  interval = 3000;
  async read(path,payload) {
    const network = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal);
    const result = await this.fetchJson('https://apiconnect.angelone.in/rest/secure/angelbroking/' + path,{
      method:'POST', headers:{ Accept:'application/json', 'Content-Type':'application/json',
        Authorization:'Bearer ' + this.credential.token, 'X-PrivateKey':this.credential.apiKey,
        'X-UserType':'USER','X-SourceID':'WEB','X-ClientLocalIP':network?.address ?? '127.0.0.1',
        'X-ClientPublicIP':this.credential.publicIp, 'X-MACAddress':network?.mac ?? '00:00:00:00:00:00' },
      body:JSON.stringify(payload)
    });
    if (['AG8001','AG8002','AG8003','AB1007'].includes(result.errorcode)) throw authError();
    if (!result.status) throw new Error('SmartAPI rejected the market-data request (' + String(result.errorcode || 'unknown').slice(0,20) + ').');
    return result.data;
  }
  async discover(names) {
    const rows = await this.fetchJson('https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json');
    return instrumentList(names,rows.filter(row => ['NSE','BSE'].includes(row.exch_seg) &&
      !row.instrumenttype && (row.exch_seg === 'BSE' || row.symbol.endsWith('-EQ')) &&
      (row.exch_seg === 'NSE' || row.symbol.endsWith('-EQ') || row.symbol === row.name))
      .map(row => ({ key:row.exch_seg+'|'+row.token, symbol:row.symbol.replace(/-EQ$/,''), exchange:row.exch_seg,
        segment:row.exch_seg+'_EQ' })));
  }
  async history(key,from,to) {
    const [exchange,symboltoken] = key.split('|');
    const rows = await this.read('historical/v1/getCandleData',{
      exchange,symboltoken,interval:'ONE_MINUTE',fromdate:from+' 09:15',todate:to+' 15:30'
    });
    return (rows || []).map(bar);
  }
  async quotes(keys) {
    const exchangeTokens = {};
    for (const key of keys) {
      const [exchange,token] = key.split('|');
      (exchangeTokens[exchange] ??= []).push(token);
    }
    const rows = await this.read('market/v1/quote/',{ mode:'FULL',exchangeTokens });
    if (!rows?.fetched?.length) throw new Error('SmartAPI returned no authorized market quotes.');
    return rows.fetched.flatMap(row => {
      const time = marketTimestamp(row.exchTradeTime ?? row.exchangeTradeTime);
      const feedTime = marketTimestamp(row.exchFeedTime ?? row.exchangeFeedTime);
      const depth = getDepth(row,row.depth?.buy?.[0],row.depth?.sell?.[0]);
      if (!time || !depth.price) return [];
      return [{ time:feedTime ?? time, live:Number.isFinite(feedTime), ticks:[{ ...depth,
        key:row.exchange+'|'+row.symbolToken, time, change:asNumber(row.percentChange), volume:asNumber(row.tradeVolume),
        lastQuantity:asNumber(row.lastTradeQty), bars:[] }] }];
    });
  }
}

export class Fyers extends SnapshotFeed {
  name = 'FYERS API';
  interval = 10000;
  async read(path,params = {}) {
    const result = await this.fetchJson('https://api-t1.fyers.in/data/'+path+'?'+new URLSearchParams(params),{
      headers:{ Authorization:this.credential.appId+':'+this.credential.token,Accept:'application/json' }
    });
    if ([-15,-16,-17].includes(result.code)) throw authError();
    if (result.s === 'no_data' && path === 'history') return { candles:[] };
    if (result.s !== 'ok' && result.code !== 200) throw new Error('FYERS rejected the market-data request.');
    return result;
  }
  async discover(names) {
    const exchanges = [...new Set(names.map(name=>name.split(':')[0]))];
    const lists = await Promise.all(exchanges.map(async exchange => {
      const rows = await this.fetchJson('https://public.fyers.in/sym_details/'+exchange+'_CM_sym_master.json');
      return Object.values(rows).filter(row=>row.exSymbol && row.isin?.startsWith('INE') && row.symTicker?.startsWith(exchange+':')
        && (exchange === 'BSE' ? /-[AB]$/.test(row.symTicker) : row.symTicker.endsWith('-EQ')))
        .map(row=>({key:row.symTicker,symbol:row.exSymbol,exchange,segment:exchange+'_EQ',casEligible:!!row.isCasEligible}));
    }));
    const instruments = instrumentList(names,lists.flat());
    this.instruments = new Map(instruments.map(i => [i.key,i]));
    return instruments;
  }
  async history(key,from,to) {
    const result = await this.read('history',{ symbol:key,resolution:'1',date_format:'1',range_from:from,range_to:to,cont_flag:'0' });
    return (result.candles || []).map(bar);
  }
  async *updates(keys) {
    const now = Date.now();
    if (!this.cachedStatus || now-this.cachedStatus.time > 12500) {
      const { marketStatus } = await this.read('marketStatus');
      this.cachedStatus = { time:now, rows:marketStatus || [] };
    }
    const segments = {};
    for (const [exchange,id] of [['NSE',10],['BSE',12]]) {
      segments[exchange+'_EQ'] = this.cachedStatus.rows.some(row => row.exchange === id && row.segment === 10 &&
        row.market_type === 'NORMAL' && row.status === 'OPEN') ? 2 : 3;
    }
    let firstError;
    let succeeded = false;
    for (const key of keys) {
      if (this.signal.aborted) return;
      try {
        const response = await this.read('depth',{ symbol:key,ohlcv_flag:'1' });
        const row = response.d?.[key];
        if (row) {
          succeeded = true;
          const time = marketTimestamp(row.ltt);
          const depth = getDepth(row,row.bids?.[0],row.ask?.[0]);
          if (time && depth.price) yield { time, segments, live:true, ticks:[{ ...depth,key,time,change:asNumber(row.chp),
            volume:asNumber(row.v),lastQuantity:asNumber(row.ltq),casEligible:this.instruments?.get(key)?.casEligible,bars:[] }] };
        }
      } catch (error) { if (error.auth) throw error; firstError ??= error; }
    }
    if (!succeeded) throw firstError ?? new Error('FYERS returned no authorized market depth.');
  }
}

export const candleRange = now => [dayOf(now - 10*86400000),dayOf(now)];
