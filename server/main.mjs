import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { Ledger, dayOf } from './ledger.mjs';
import { Agent } from './agent.mjs';
import { Credentials } from './credentials.mjs';
import { strategies } from './strategy.mjs';
import { spotModes, spotStrategies } from './spot-strategy.mjs';
import { providerNames } from './providers.mjs';
import { widgetCsp, widgetPage } from './widgets.mjs';

const port = Number(process.env.TRADEGUARD_PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('TRADEGUARD_PORT must be an integer between 1 and 65535.');
  process.exit(1);
}
const host = '127.0.0.1';
const origin = 'http://' + host + ':' + port;
const widgetHost = 'localhost:' + port;
const widgetOrigin = 'http://' + widgetHost;
const directory = resolve(process.env.TRADEGUARD_DATA || 'data');
let ledger, agent;
let ready = false;
const vault = name => new Credentials(directory,name);
async function useProvider(name) {
  if (ledger.state.settings.marketMode === 'crypto') {
    agent.connect(null,'CoinDCX');
    return;
  }
  if (name === 'None') {
    agent.connect(null,name);
    return;
  }
  let credential;
  try { credential = await vault(name).load(); }
  catch {
    agent.connect(null,name);
    agent.feed.status = 'Saved credential could not be decrypted. Replace it in Connection setup.';
    return;
  }
  agent.connect(credential,name);
}
const csrf = randomUUID();
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', woff: 'font/woff', woff2: 'font/woff2' };
const numberOptions = {
  maxPositions: [1,20,true], maxRisk: [0.01,10000], cryptoWatchlistSize:[1,50,true],
  dailyTrades: [1,100,true], minNetRR:[1,10], stop: [0.1,10],
  target: [0.2,30], trailing: [0,10], frequency: [1,120,true], cooldown: [1,360,true],
  lossStreak: [1,10,true], bseRate: [0,1], cryptoStop:[0.1,10], cryptoTarget:[0.2,30]
};
function settings(input) {
  const result = { ...ledger.state.settings };
  for (const [key,[low,high,integer]] of Object.entries(numberOptions)) {
    if (!Object.hasOwn(input,key)) continue;
    const value = input[key];
    if (!Number.isFinite(value) || value < low || value > high || integer && !Number.isInteger(value)) {
      throw new Error(key + ' must be between ' + low + ' and ' + high + '.');
    }
    result[key] = value;
  }
  for (const key of ['sound']) {
    if (!Object.hasOwn(input,key)) continue;
    if (typeof input[key] !== 'boolean') throw new Error('Invalid toggle: ' + key);
    result[key] = input[key];
  }
  if (!Array.isArray(input.universe) || !input.universe.length || input.universe.length > 24 ||
    input.universe.some(name => typeof name !== 'string' || !/^(NSE|BSE):[A-Z0-9&_.-]{1,30}$/.test(name))) {
    throw new Error('Enter 1 to 24 symbols in NSE:SYMBOL or BSE:SYMBOL format.');
  }
  if (!Array.isArray(input.strategies) || input.strategies.some(name => !strategies.includes(name))) throw new Error('Unknown strategy.');
  if (!providerNames.includes(input.provider)) throw new Error('Choose a supported data provider.');
  result.provider = input.provider;
  if (Object.hasOwn(input,'strategyMode')) {
    if (!spotModes.includes(input.strategyMode)) throw new Error('Choose a supported spot strategy mode.');
    result.strategyMode=input.strategyMode;
  }
  if (Object.hasOwn(input,'spotStrategies')) {
    if (!Array.isArray(input.spotStrategies)||input.spotStrategies.some(name=>!spotStrategies.includes(name))) {
      throw new Error('Choose supported spot entry strategies.');
    }
    result.spotStrategies=[...new Set(input.spotStrategies)];
  }
  if (Object.hasOwn(input,'qualityMode')) {
    if (typeof input.qualityMode!=='boolean') throw new Error('Choose a valid strategy mode.');
    result.qualityMode=input.qualityMode;
  }
  result.providerSelected = true;
  result.universe = [...new Set(input.universe)];
  result.strategies = [...new Set(input.strategies)];
  if (result.target < result.stop * 2) throw new Error('Profit target must be at least twice the stop distance.');
  if (result.cryptoTarget < result.cryptoStop*2) throw new Error('Crypto target must be at least twice its stop distance.');
  return result;
}
function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}
function connectionFields(input) {
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!/^[A-Za-z0-9_.~-]{20,4096}$/.test(token)) throw new Error('Enter a valid market-data access token.');
  if (input.provider === 'Upstox') return { token };
  if (input.provider === 'FYERS' && typeof input.appId === 'string' && /^[A-Z0-9-]{6,40}$/i.test(input.appId.trim())) {
    return { token,appId:input.appId.trim() };
  }
  if (input.provider === 'Angel One' && typeof input.apiKey === 'string' && /^[A-Z0-9_-]{4,128}$/i.test(input.apiKey.trim())
    && typeof input.publicIp === 'string' && isIP(input.publicIp.trim()) === 4) {
    return { token,apiKey:input.apiKey.trim(),publicIp:input.publicIp.trim() };
  }
  throw new Error(input.provider === 'FYERS' ? 'Enter the FYERS App ID.' : 'Enter the SmartAPI API key and registered public IPv4 address.');
}
async function body(request) {
  let data = '';
  for await (const chunk of request) {
    data += chunk;
    if (data.length > 16384) throw new Error('Request too large.');
  }
  const parsed = JSON.parse(data);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object.');
  return parsed;
}

const server = createServer(async (request,response) => {
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('Referrer-Policy','no-referrer');
  response.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://" + host + ':' + port +
    '; frame-src ' + widgetOrigin + "; frame-ancestors 'none'");
  const onWidgetHost = request.headers.host === widgetHost;
  if (request.headers.host !== host + ':' + port && !onWidgetHost) return json(response,{ error: 'Loopback host required.' },403);
  const url = new URL(request.url, origin);
  const path = url.pathname;
  try {
    if (onWidgetHost && request.method === 'GET' && path.startsWith('/widgets/')) {
      const page = widgetPage(path.slice('/widgets/'.length),url.searchParams,origin);
      if (!page) return json(response,{ error:'Unknown market widget.' },404);
      response.writeHead(200,{ 'Content-Type':types.html,'Cache-Control':'no-store','Content-Security-Policy':widgetCsp(origin) });
      response.end(page);
      return;
    }
    if (onWidgetHost && (path !== '/widget-loader.js' || request.method !== 'GET')) return json(response,{ error:'Unknown market widget.' },404);
    if (request.method === 'GET' && path === '/healthz') return json(response,{ app:'tradeguard-ai',ready },ready ? 200 : 503);
    if (!ready) return json(response,{ error:'TradeGuard AI is starting.' },503);
    if (request.method === 'GET' && path === '/api/state') return json(response,{ ...agent.snapshot(), csrf, strategyOptions: strategies, providerNames });
    if (request.method === 'POST' && path.startsWith('/api/')) {
      if (request.headers.origin !== origin || request.headers['x-tradeguard-token'] !== csrf ||
        request.headers['content-type'] !== 'application/json') return json(response,{ error: 'Invalid local session.' },403);
      const input = await body(request);
      if (path === '/api/control') agent.control(input.action);
      else if (path==='/api/daily-risk') {
        if (input.confirm!==true) throw new Error('Confirm the daily risk settings before applying.');
        for (const value of [input.profit,input.loss]) {
          if (value!==null && (!Number.isFinite(value)||value<0.01||value>1000000)) throw new Error('Enter a positive INR limit or leave it empty.');
        }
        if (!Number.isFinite(input.allocationPct)||input.allocationPct<0.01||input.allocationPct>100) {
          throw new Error('Capital allocation must be between 0.01% and 100%.');
        }
        const now=Date.now();
        ledger.state.dailyLimits={day:dayOf(now),profit:input.profit,loss:input.loss};
        ledger.state.settings.allocationPct=input.allocationPct;
        ledger.cancel('BUY','Manual risk settings updated.',now);
        ledger.enforceDailyLimits(now);
        agent.monitor(now,true);
        ledger.commit();
      }
      else if (path === '/api/market') {
        if (!['crypto','equities'].includes(input.mode)) throw new Error('Choose Indian equities or cryptocurrency.');
        if (input.mode !== ledger.state.settings.marketMode) {
          if (Object.keys(ledger.state.positions).length) throw new Error('Close existing paper positions before switching asset classes.');
          agent.control('STOP');
          ledger.state.settings.marketMode=input.mode;
          ledger.state.settings.marketModeSelected=true;
          ledger.commit();
          await useProvider(ledger.state.settings.provider);
        } else if (!ledger.state.settings.marketModeSelected) {
          ledger.state.settings.marketModeSelected=true;
          ledger.commit();
        }
      }
      else if (path === '/api/reset') {
        if (input.confirm !== 'RESET PAPER WALLET') throw new Error('Confirmation is required.');
        ledger.reset();
        agent.lastSignals.clear();
        agent.lastScans.clear();
        agent.entryAttempts.clear();
      } else if (path === '/api/settings') {
        const previousSize=ledger.state.settings.cryptoWatchlistSize;
        const next = settings(input);
        const switched = next.provider !== ledger.state.settings.provider;
        const changed = JSON.stringify(next.universe) !== JSON.stringify(ledger.state.settings.universe);
        if (switched) agent.control('STOP');
        ledger.cancel('BUY','Agent settings changed.');
        ledger.state.settings = next;
        ledger.commit();
        agent.lastSignals.clear();
        agent.lastScans.clear();
        if (agent.crypto && next.cryptoWatchlistSize!==previousSize) await useProvider(next.provider);
        else if (!agent.crypto && switched) await useProvider(next.provider);
        else if (!agent.crypto && changed) await useProvider(next.provider);
      } else if (path === '/api/connection') {
        const name = input.provider ?? ledger.state.settings.provider;
        if (!providerNames.includes(name) || name === 'None') throw new Error('Choose an equity market-data provider.');
        if (input.action === 'retry' || input.action === 'select') {
          if (ledger.state.settings.provider !== name) agent.control('STOP');
          ledger.state.settings.provider = name;
          ledger.state.settings.providerSelected = true;
          ledger.commit();
          if (!agent.crypto) await useProvider(name);
        }
        else {
          const credential = input.action === 'disconnect' ? null : connectionFields({ ...input,provider:name });
          await vault(name).save(credential);
          agent.control('STOP');
          ledger.state.settings.provider = name;
          ledger.state.settings.providerSelected = true;
          ledger.commit();
          if (!agent.crypto) agent.connect(credential,name);
        }
      } else return json(response,{ error: 'Unknown action.' },404);
      return json(response,{ ...agent.snapshot(), csrf, strategyOptions: strategies, providerNames });
    }
    const file = path === '/' ? 'index.html' : basename(path);
    const ext = file.split('.').at(-1);
    if (request.method !== 'GET' || !Object.hasOwn(types,ext) || (path !== '/' && path !== '/' + file)) {
      return json(response,{ error: 'Not found.' },404);
    }
    const data = await readFile(resolve('public',file));
    response.writeHead(200, { 'Content-Type': types[ext], 'Cache-Control': 'no-cache' });
    response.end(data);
  } catch (error) {
    const status = error.code === 'ENOENT' ? 404 : error instanceof SyntaxError ? 400 : 422;
    return json(response,{ error: status === 404 ? 'Not found.' : status === 400 ? 'Invalid JSON.' : error.message },status);
  }
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
server.on('upgrade',(request,socket,head) => {
  if (!ready || request.url !== '/stream' || request.headers.origin !== origin || request.headers.host !== host + ':' + port) return socket.destroy();
  sockets.handleUpgrade(request,socket,head,client => {
    client.on('error', () => {});
    client.send(JSON.stringify(agent.snapshot()));
  });
});
try {
  server.listen(port,host);
  await once(server,'listening');
} catch (error) {
  if (error.code === 'EADDRINUSE') {
    const existing = await fetch(origin + '/healthz',{ signal:AbortSignal.timeout(1500),redirect:'error' })
      .then(response => response.json()).catch(() => null);
    if (existing?.app === 'tradeguard-ai') {
      console.log('TradeGuard AI is ' + (existing.ready ? 'already running' : 'starting') + ' at ' + origin);
      process.exit(0);
    }
    console.error('Port ' + port + ' is already in use. Close the other listener before starting TradeGuard AI.');
  } else {
    console.error('TradeGuard AI could not bind to ' + origin + '. ' + error.message);
  }
  process.exit(1);
}
try {
  await mkdir(directory,{ recursive: true });
  ledger = new Ledger(resolve(directory,'tradeguard.sqlite'));
  const validation=await readFile(resolve(directory,'strategy-validation.json'),'utf8').then(JSON.parse).catch(()=>null);
  agent=new Agent(ledger,undefined,validation?.version===2&&validation.feeModel==='coindcx-general-inr-v1'
    &&Array.isArray(validation.perStrategy)?validation.perStrategy:[]);
  // Migrate the former automatic Upstox selection only if it was never configured.
  if (ledger.state.settings.provider === 'Upstox' && !ledger.state.settings.providerSelected) {
    const saved = await vault('Upstox').load().catch(()=>null);
    if (!saved) {
      ledger.state.settings.provider='None';
      ledger.commit();
    }
  }
  if (!ledger.state.settings.marketModeSelected && ledger.state.settings.marketMode==='equities' &&
      ledger.state.settings.provider==='None' && !Object.keys(ledger.state.positions).length) {
    ledger.state.settings.marketMode='crypto';
    ledger.commit();
  }
  await useProvider(ledger.state.settings.provider);
  ready = true;
} catch (error) {
  console.error('TradeGuard AI could not initialize its local data. ' + error.message);
  process.exit(1);
}
function background(work) {
  try {
    work();
  } catch (error) {
    agent.connection?.abort();
    agent.feed = { connected: false, status: 'Local engine halted: ' + error.message };
    console.error(agent.feed.status);
  }
}
background(() => agent.cycle());
setInterval(() => background(() => agent.cycle()),1000);
setInterval(() => background(() => {
  if (!sockets.clients.size) return;
  const message = JSON.stringify(agent.snapshot());
  for (const client of sockets.clients) {
    if (client.readyState === 1 && client.bufferedAmount < 1048576) client.send(message);
  }
}),1000);
console.log('TradeGuard AI running at ' + origin);
