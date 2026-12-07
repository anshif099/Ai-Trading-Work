import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import protobuf from 'protobufjs';
import WebSocket from 'ws';

const schema = protobuf.parse(readFileSync(new URL('./market.proto', import.meta.url), 'utf8'))
  .root.lookupType('FeedResponse');
const base = 'https://api.upstox.com';

export function decodeFrame(bytes) {
  const message = schema.toObject(schema.decode(bytes), { longs: Number });
  return {
    time: message.currentTs, live: message.type === 1,
    segments: message.marketInfo?.segmentStatus,
    auctions: message.marketInfo?.casMarketStatus,
    ticks: Object.entries(message.feeds || {}).flatMap(([key, feed]) => {
      const market = feed.fullFeed?.marketFF;
      const quote = market?.marketLevel?.bidAskQuote?.[0];
      const ltpc = market?.ltpc || feed.ltpc;
      if (!ltpc?.ltp || !ltpc.ltt) return [];
      return [{ key, price: ltpc.ltp, time: ltpc.ltt, lastQuantity: ltpc.ltq,
        change: ltpc.cp > 0 ? 100*(ltpc.ltp/ltpc.cp - 1) : null,
        bid: quote?.bidP, ask: quote?.askP, bidQuantity: quote?.bidQ, askQuantity: quote?.askQ,
        volume: market?.vtt, casEligible: !!market?.casEligible,
        bars: (market?.marketOHLC?.ohlc || []).filter(bar => bar.interval === 'I1')
          .map(bar => ({ time: bar.ts, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.vol ?? 0 })) }];
    })
  };
}

export class Upstox {
  name = 'Upstox V3';
  constructor(token, signal, request = fetch) {
    this.token = token;
    this.signal = signal;
    this.request = request;
  }
  async get(path) {
    const result = await this.request(base + path, {
      headers: { Authorization: 'Bearer ' + this.token, Accept: 'application/json' },
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(12000)]), redirect: 'error'
    });
    if (result.status === 401 || result.status === 403) {
      throw Object.assign(new Error('Upstox rejected the credential. Replace the token in Connection setup.'), { auth: true });
    }
    if (!result.ok) throw new Error('Upstox HTTP ' + result.status + ' (' + path.split('/')[2] + ')');
    const body = await result.json();
    if (body.status !== 'success') throw new Error('Upstox rejected the request.');
    return body.data;
  }
  async discover(names) {
    const exchanges = [...new Set(names.map(name => name.split(':')[0]))];
    const lists = await Promise.all(exchanges.map(async exchange => {
      const response = await this.request('https://assets.upstox.com/market-quote/instruments/exchange/' + exchange + '.json.gz',
        { signal: AbortSignal.any([this.signal, AbortSignal.timeout(18000)]) });
      if (!response.ok) throw new Error('Instrument master HTTP ' + response.status);
      const bytes = Buffer.from(await response.arrayBuffer());
      return JSON.parse((bytes[0] === 31 ? gunzipSync(bytes) : bytes).toString());
    }));
    const equities = new Map();
    for (const instrument of lists.flat()) {
      if (['NSE_EQ','BSE_EQ'].includes(instrument.segment) && instrument.instrument_type === 'EQ') {
        equities.set(instrument.exchange + ':' + instrument.trading_symbol, {
          key: instrument.instrument_key, symbol: instrument.trading_symbol,
          exchange: instrument.exchange, segment: instrument.segment
        });
      }
    }
    const instruments = names.map(name => equities.get(name));
    const missing = names.filter((_, i) => !instruments[i]);
    if (missing.length) throw new Error('Not found as listed cash equities: ' + missing.join(', '));
    return instruments;
  }
  async history(key, from, to) {
    const instrument = encodeURIComponent(key);
    const history = await this.get('/v3/historical-candle/' + instrument + '/minutes/1/' + to + '/' + from);
    const today = await this.get('/v3/historical-candle/intraday/' + instrument + '/minutes/1');
    return [...history.candles, ...today.candles].map(([time, open, high, low, close, volume]) =>
      ({ time: Date.parse(time), open, high, low, close, volume }));
  }
  async sessions(day) {
    return this.get('/v2/market/timings/' + day);
  }
  async holidays() {
    return this.get('/v2/market/holidays');
  }
  async stream(keys, onStatus, onFrame) {
    const authorization = await this.get('/v3/feed/market-data-feed/authorize');
    const url = new URL(authorization.authorizedRedirectUri ?? authorization.authorized_redirect_uri);
    if (url.protocol !== 'wss:' || !url.hostname.endsWith('.upstox.com')) throw new Error('Unexpected feed host.');
    if (this.signal.aborted) return;
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { handshakeTimeout: 12000, maxPayload: 4 * 1024 * 1024 });
      let lastFrame = Date.now();
      let problem;
      const abort = () => socket.terminate();
      this.signal.addEventListener('abort', abort, { once: true });
      const watchdog = setInterval(() => {
        if (Date.now() - lastFrame > (onStatus('check') ? 25000 : 120000)) {
          problem = new Error('Feed heartbeat timed out.');
          socket.terminate();
        }
      }, 5000);
      socket.on('ping', () => { lastFrame = Date.now(); });
      socket.on('open', () => {
        onStatus('subscribed');
        socket.send(Buffer.from(JSON.stringify({ guid: randomUUID(), method: 'sub',
          data: { mode: 'full', instrumentKeys: keys } })));
      });
      socket.on('message', bytes => {
        try {
          const frame = decodeFrame(bytes);
          lastFrame = Date.now();
          onFrame(frame);
        } catch {
          problem = new Error('Could not process Upstox market frame.');
          socket.terminate();
        }
      });
      socket.on('error', () => { problem ||= new Error('Market WebSocket connection failed.'); });
      socket.on('close', () => {
        clearInterval(watchdog);
        this.signal.removeEventListener('abort', abort);
        onStatus('closed');
        if (this.signal.aborted) resolve();
        else reject(problem || new Error('Market WebSocket closed.'));
      });
    });
  }
}
