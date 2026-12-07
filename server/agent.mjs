import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, candleRange } from './providers.mjs';
import { localCalendar } from './calendar.mjs';
import { dayOf, isFresh, money } from './ledger.mjs';
import { analyze, fiveMinuteTrend, qualityGate } from './strategy.mjs';
import { cryptoPairLimit, cryptoUniverse } from './coindcx.mjs';
import { spotEntries } from './spot-strategy.mjs';

const rejectionCodes=['minimum_order','insufficient_capital','stale_data','high_spread','low_liquidity',
  'insufficient_volume','strategy_conditions','insufficient_net_profit','risk_reward','disabled_strategies',
  'missing_history','configuration','unvalidated_strategy','risk_controls'];

const days = 86400000;
const sessionDate = (now, offset) => dayOf(now + offset*days);
const average = values => values.length ? values.reduce((a,b) => a+b,0)/values.length : null;

export class Agent {
  constructor(ledger,provider=createProvider,validation=null) {
    this.ledger = ledger;
    this.provider = provider;
    this.validation=validation;
    this.ticks = new Map();
    this.instruments = new Map((ledger.state.instruments || []).map(instrument => [instrument.key,instrument]));
    this.segments = {};
    this.auctions = {};
    this.sessions = [];
    this.feed = { status: 'No token configured', connected: false };
    this.lastSignals = new Map();
    this.lastScans = new Map();
    this.protection = '';
    this.started = Date.now();
    this.subscriptionKeys = new Map();
    this.liveCandles = new Map();
    this.scanCycles=0;
    this.detectedSpotSignals=0;
    this.lastMatchedBars=new Map();
    this.technicalCache=new Map();
    this.entryAttempts=new Map();
    this.opportunities=[];
    this.noTradeReason='Waiting for market data.';
    this.cryptoSymbols=null;
    this.pendingCandles=new Map();
  }
  get crypto() { return this.ledger.state.settings.marketMode === 'crypto'; }
  universe() { return this.crypto ? this.cryptoSymbols??cryptoUniverse : this.ledger.state.settings.universe; }
  validated(instrument,strategy) {
    if (instrument.marketType!=='crypto'||this.validation===null) return true;
    const s=this.ledger.state.settings;
    return s.cryptoStop===1&&s.cryptoTarget===6&&s.trailing===0.8&&s.minNetRR===2
      && this.validation.some(row=>row.approved&&row.symbol===instrument.symbol&&row.strategy===strategy&&
        row.mode===s.strategyMode&&row.allocationPct===s.allocationPct);
  }
  connect(token, name = this.ledger.state.settings.provider) {
    this.token = token;
    this.connection?.abort();
    const publicFeed=name === 'CoinDCX';
    this.feed = { provider:name, status: token || publicFeed ? 'Connecting market data' : 'No equity data source selected', connected: false,
      connecting:!!(token || publicFeed), ticks:0, diagnostics:{ websocket:publicFeed?'CONNECTING':'—',reconnections:0 } };
    this.sessions = [];
    this.calendarDay = null;
    this.segments = {};
    this.auctions = {};
    this.ticks.clear();
    this.liveCandles.clear();
    this.technicalCache.clear();
    this.entryAttempts.clear();
    this.opportunities=[];
    this.cryptoSymbols=null;
    this.pendingCandles.clear();
    this.lastSignals.clear();
    this.lastScans.clear();
    this.connection = new AbortController();
    if (token || publicFeed) void this.run(this.provider(token,this.connection.signal,name),this.connection.signal);
  }
  async calendar(provider, signal) {
    const now = Date.now(), day = dayOf(now);
    const holidays = await provider.holidays();
    if (!Array.isArray(holidays)) throw new Error('Invalid exchange holiday response.');
    const dates = Array.from({ length: 8 }, (_, i) => sessionDate(now,i));
    const sessions = [];
    for (const [index, value] of dates.entries()) {
      const closed = new Set(holidays.filter(row => row.date === value).flatMap(row => row.closed_exchanges || []));
      const timing = await provider.sessions(value);
      for (const row of timing) {
        if (['NSE','BSE'].includes(row.exchange) && !closed.has(row.exchange) && dayOf(row.start_time) === value &&
          row.end_time > row.start_time) {
          sessions.push({ exchange: row.exchange, start: row.start_time, end: row.end_time });
        }
      }
      if (index >= 1 && ['NSE','BSE'].every(exchange => sessions.some(row => row.exchange === exchange && row.start > now))) break;
    }
    if (!signal.aborted) {
      this.calendarDay = day;
      this.sessions = sessions;
      this.feed.restVerified = true;
    }
  }
  scheduled(exchange, now) {
    return this.calendarDay === dayOf(now) && this.sessions.find(s => s.exchange === exchange && s.start <= now && s.end > now);
  }
  session(exchange, now) {
    if (exchange === 'COINDCX') return this.crypto && this.feed.connected ? { exchange,start:0,end:Infinity } : null;
    const scheduled = this.scheduled(exchange,now) ||
      (this.feed.transport === 'HTTPS snapshots' ? localCalendar(now).sessions.find(s => s.exchange === exchange && s.start <= now && s.end > now) : null);
    return this.feed.connected && this.segments[exchange + '_EQ'] === 2 && scheduled;
  }
  instrumentSession(instrument, tick, now) {
    const session = this.session(instrument.exchange,now);
    if (!session || (!tick.casEligible && this.feed.provider !== 'Angel One')) return session;
    const auction = this.auctions[instrument.segment]?.status;
    if (auction && auction !== 'NORMAL_OPEN' && auction !== 'NORMAL') return false;
    return { ...session, end:Math.min(session.end, Date.parse(dayOf(now)+'T15:15:00+05:30')) };
  }
  async run(provider, signal) {
    let attempt = 0;
    provider.diagnostics = patch => {
      if (!signal.aborted) Object.assign(this.feed.diagnostics,patch);
    };
    while (!signal.aborted) {
      let refresh;
      try {
        if (provider.holidays) await this.calendar(provider, signal);
        const required=Object.values(this.ledger.state.positions).map(p=>p.exchange+':'+p.symbol);
        const names = [...new Set([...this.universe(),...required])];
        const discovered = await provider.discover(names,this.crypto&&this.feed.provider==='CoinDCX'
          ? {limit:Math.min(this.ledger.state.settings.cryptoWatchlistSize,cryptoPairLimit),required} : undefined);
        if (signal.aborted) return;
        const previous = this.ledger.state.instruments || [];
        const bySymbol = new Map([...previous,...Object.values(this.ledger.state.positions)]
          .map(i => [i.exchange + ':' + i.symbol,i.key]));
        const instruments = discovered.map(i => ({ ...i, providerKey:i.key, key:bySymbol.get(i.exchange+':'+i.symbol) ?? i.exchange+':'+i.symbol }));
        if (this.crypto && this.feed.provider==='CoinDCX') this.cryptoSymbols=instruments.map(i=>i.exchange+':'+i.symbol);
        this.subscriptionKeys = new Map(instruments.map(i=>[i.providerKey,i.key]));
        this.instruments = new Map(instruments.map(instrument => [instrument.key, instrument]));
        this.ledger.state.instruments = [...previous.filter(i=>
          !instruments.some(next=>next.key===i.key)),...instruments];
        this.ledger.commit();
        this.feed.instruments = instruments.length;
        this.feed.transport = provider.transport || 'WebSocket';
        this.feed.label = provider.name || this.feed.provider;
        this.feed.status = 'Connecting authorized market data';
        let historyRunning = false;
        const warmed=new Set();
        this.feed.historyLoaded=0;
        const loadInstrument=async instrument=>{
          try {
            const now=Date.now(), [from,to]=candleRange(now);
            const backfill=!warmed.has(instrument.key);
            const bars=await provider.history(instrument.providerKey,backfill ? from : to,
              provider.holidays ? sessionDate(now,-1) : to,backfill);
            if (signal.aborted) return;
            this.ledger.storeBars(instrument.key,bars.map(b=>({...b,source:this.feed.label})),Date.now());
            if (this.candles(instrument.key,Date.now()).length>=51) warmed.add(instrument.key);
            this.feed.historyLoaded=warmed.size;
          } catch (error) {
            if (!signal.aborted) this.feed.history=error.auth ? 'Credential rejected for historical candles' : 'Some historical candles could not be loaded';
          }
        };
        const loadHistory = async () => {
          if (historyRunning) return;
          historyRunning = true;
          try {
            if (this.crypto && this.feed.provider==='CoinDCX') {
              const now=Date.now();
              const needed=instruments.filter(i=>!warmed.has(i.key) || now-(this.candles(i.key,now).at(-1)?.time??0)>=120000);
              for (let i=0;i<needed.length&&!signal.aborted;i+=5) {
                await Promise.all(needed.slice(i,i+5).map(loadInstrument));
              }
              return;
            }
            for (const instrument of instruments) {
              if (signal.aborted) return;
              await loadInstrument(instrument);
              if (provider.transport) await delay(750,null,{ signal }).catch(()=>{});
            }
          } finally {
            historyRunning = false;
          }
        };
        void loadHistory();
        let refreshing = false;
        refresh = setInterval(async () => {
          if (!provider.holidays) {
              if (this.feed.connected && (this.crypto || this.marketCalendar(Date.now()).sessions.some(s => s.start <= Date.now() && s.end > Date.now()))) void loadHistory();
            return;
          }
          if (refreshing || this.calendarDay === dayOf(Date.now())) return;
          refreshing = true;
          try { await this.calendar(provider, signal); }
          catch { if (!signal.aborted) this.feed.status = 'Exchange calendar refresh failed'; }
          finally { refreshing = false; }
        }, provider.holidays ? 15000 : this.crypto?20000:60000);
        await provider.stream(instruments.map(i => i.providerKey), status => {
          if (status === 'check') {
            const now = Date.now();
            return this.crypto || this.marketCalendar(now).sessions.some(s=>s.start <= now && s.end > now);
          }
          if (signal.aborted) return;
          this.feed.connected = status === 'subscribed';
          this.feed.connecting = !this.feed.connected && this.crypto;
          this.feed.status = this.feed.connected ? 'Market data connection established' : 'Market data connection lost';
          if (this.feed.connected) this.feed.restVerified = true;
          this.feed.latest = null;
          this.segments = {};
          this.auctions = {};
          this.ticks.clear();
        }, frame => {
          if (signal.aborted) return;
          attempt = 0;
          this.frame(frame, Date.now());
        });
      } catch (error) {
        if (signal.aborted) return;
        this.feed.connected = false;
        this.feed.connecting = !error.auth;
        this.segments = {};
        this.feed.status = error.auth ? 'Credential expired or rejected · replace token'
          : (error.message === 'fetch failed' ? 'Cannot reach ' + this.feed.provider + (error.cause?.code?' ('+error.cause.code+')':'') : error.message);
        this.feed.diagnostics.connectionError=this.feed.status;
        this.feed.diagnostics.discoveryRetries=attempt+1;
        this.ledger.log(this.feed.status, 'WARN');
        this.ledger.commit();
        if (error.auth) return;
        await delay(Math.max((error.retryAt??0)-Date.now(),Math.min(60000,1500*2**Math.min(attempt++,6))),null,{signal}).catch(()=>{});
      } finally {
        clearInterval(refresh);
      }
    }
  }
  frame(frame, now) {
    Object.assign(this.segments, frame.segments);
    Object.assign(this.auctions, frame.auctions);
    if (frame.segments) this.feed.status = 'Exchange status received';
    for (const bar of frame.closedBars??[]) {
      const {key:remoteKey,...candle}=bar;
      const key=this.subscriptionKeys.get(remoteKey);
      if (!key || !Number.isFinite(candle.time)) continue;
      const completed={...candle,source:this.feed.label};
      if (candle.time+60000<=now) this.ledger.storeBars(key,[completed],now);
      else if (candle.time+60000<=now+3000) this.pendingCandles.set(key,completed);
    }
    const orderCount=this.ledger.state.orders.length;
    const lastFill=this.ledger.state.lastFillTime;
    const cash=this.ledger.state.cash;
    for (const source of frame.ticks) {
      const key = this.subscriptionKeys.get(source.key) ?? source.key;
      const instrument = this.instruments.get(key);
      if (!instrument) continue;
      if (!(source.time > 0 && source.time <= now + 3000 && Number.isFinite(source.price) && source.price > 0)) continue;
      const prior = this.ticks.get(key);
      const tick = { ...source, key, source:this.feed.label ?? this.feed.provider, feedTime: frame.time, live: frame.live };
      if (prior && (prior.feedTime > frame.time || prior.time > tick.time)) continue;
      if (this.feed.provider === 'Angel One') {
        const schedule = this.marketCalendar(now).sessions.find(s=>s.exchange === instrument.exchange && s.start <= now && s.end > now);
        if (schedule && tick.time >= schedule.start) this.segments[instrument.segment] = 2;
      }
      this.ticks.set(tick.key, tick);
      this.feed.ticks=(this.feed.ticks??0)+1;
      this.ledger.storeQuote(tick);
      this.feed.lastUpdate = Math.max(this.feed.lastUpdate ?? 0,tick.time);
      if (frame.time > 0) this.ledger.storeBars(tick.key, (source.bars || []).map(b => ({ ...b,source:tick.source })), Math.min(now,frame.time));
      const currentSession = this.session(instrument.exchange,now);
      if (!isFresh(tick, now) || !currentSession || tick.time < currentSession.start) continue;
      const minute=Math.floor(tick.time/60000)*60000;
      const candle=this.liveCandles.get(key);
      if (candle?.time===minute) {
        candle.high=Math.max(candle.high,tick.price);
        candle.low=Math.min(candle.low,tick.price);
        candle.close=tick.price;
      } else {
        this.liveCandles.set(key,{ time:minute,open:tick.price,high:tick.price,low:tick.price,close:tick.price });
      }
      if (tick.time >= (this.feed.latest ?? 0)) {
        this.feed.latest = tick.time;
        this.feed.latency = Math.max(0, now - frame.time);
        this.feed.transport=frame.transport ?? this.feed.transport;
        this.feed.marketPrice=tick.price;
        this.feed.marketSymbol=instrument.symbol;
        this.feed.lastSuccess=now;
        if (this.feed.diagnostics) {
          this.feed.diagnostics.connectionError='';
          this.feed.diagnostics.priceError='';
        }
        this.feed.status = 'Live market ticks received via ' + (this.feed.transport??'authorized feed');
      }
      const executable = this.instrumentSession(instrument,tick,now);
      this.ledger.tick(tick, instrument, executable && executable.end > now ? executable : null, now);
      if (this.ledger.state.positions[key]) {
        this.ledger.sample(now);
        const risk=this.ledger.risk(now,false);
        if (this.ledger.state.mode==='RUNNING' && risk && !risk.includes('cooldown')) {
          this.ledger.log(risk,'RISK',now);
          this.ledger.command('RISK PAUSED',now);
        }
      }
    }
    if (orderCount!==this.ledger.state.orders.length || lastFill!==this.ledger.state.lastFillTime || cash!==this.ledger.state.cash) {
      this.ledger.sample(now);
      this.ledger.commit();
    }
  }
  marketCalendar(now) {
    return this.calendarDay === dayOf(now) ? { day:this.calendarDay,sessions:this.sessions } : localCalendar(now);
  }
  cycle(now = Date.now()) {
    this.monitor(now);
    this.trade(now);
  }
  trade(now = Date.now()) {
    const { state } = this.ledger;
    this.ledger.expire(now, exchange=>!!this.session(exchange,now));
    this.ledger.sample(now);
    this.ledger.enforceDailyLimits(now);
    const protection = this.ledger.risk(now,false);
    if (protection !== this.protection && protection) this.ledger.log(protection,'RISK',now);
    this.protection = protection;
    if (state.mode === 'RUNNING' && protection && !protection.includes('cooldown')) this.ledger.command('RISK PAUSED',now);
    const available = this.opportunities.filter(s=>s.eligible);
    if (state.mode === 'RUNNING' && !protection) for (const signal of available) {
      const tick = this.ticks.get(signal.key), instrument = this.instruments.get(signal.key);
      const session = tick && instrument && this.instrumentSession(instrument,tick,now);
      if (!session || !isFresh(tick,now) || session.end - now <= 300000) continue;
      if (!this.validated(instrument,signal.strategy)) continue;
      const reassessment=this.ledger.assessEntry(tick,instrument,now);
      if (!reassessment.qty) {
        signal.eligible=false;
        signal.entryStatus=reassessment.reason;
        continue;
      }
      signal.execution = this.ledger.submit(tick,instrument,signal.strategy,now);
      this.ledger.log(signal.symbol + ' · ' + signal.execution,'ORDER',now);
      if (signal.execution.startsWith('Paper limit')) this.entryAttempts.set(signal.key,signal.bar);
      signal.entryStatus=signal.execution;
    }
    const buy=state.orders.find(order=>order.side==='BUY'&&order.status==='PENDING');
    const minimums=[...this.instruments.values()].filter(i=>i.marketType==='crypto').map(i=>i.minNotional);
    const cap=this.ledger.allocation(now);
    const minimumBlocked=this.crypto&&minimums.length&&minimums.every(minimum=>minimum>cap);
    this.noTradeReason=state.mode!=='RUNNING' ? protection||'Paper entries are stopped. Market monitoring continues.'
      : protection || (buy?buy.symbol+' limit pending a subsequent eligible trade.'
        : !this.feed.connected?'Waiting for the market-data connection.'
        : minimumBlocked?'MINIMUM ORDER VALUE NOT MET · ₹'+cap.toFixed(2)+' allocation is below the lowest spot minimum of ₹'+Math.min(...minimums).toFixed(2)+'.'
        : this.opportunities[0] ? this.opportunities[0].symbol+' · '+this.opportunities[0].entryStatus
        : 'No subscribed instruments are available.');
    this.ledger.flushQuotes();
    this.ledger.commit();
  }
  monitor(now = Date.now(), force = false) {
    const { state } = this.ledger, { settings } = state;
    this.scanCycles++;
    for (const [key,bar] of this.pendingCandles) {
      if (bar.time+60000>now) continue;
      this.ledger.storeBars(key,[bar],now);
      this.pendingCandles.delete(key);
    }
    const open = exchange => this.feed.connected && !!this.session(exchange, now);
    const ranked = [];
    const watchlist=new Set(this.universe());
    const spot=this.crypto&&this.validation!==null;
    const allocation=spot?this.ledger.allocation(now):null;
    for (const [key,instrument] of this.instruments) {
      if (!watchlist.has(instrument.exchange+':'+instrument.symbol)) continue;
      const tick=this.ticks.get(key);
      const fresh=isFresh(tick,now);
      const minimum=spot?this.ledger.minimumOrder(fresh?tick:null,instrument):null;
      if (!open(instrument.exchange) || !isFresh(tick,now)) {
        ranked.push({...instrument,action:'SKIP',eligible:false,score:0,minimum,rejectionCode:'stale_data',
          entryStatus:!this.feed.connected?'Market data disconnected.':!open(instrument.exchange)?'Market session is closed.'
            :tick?'Latest genuine trade is '+Math.max(0,Math.floor((now-tick.time)/1000))+'s old or arrived late.':'No genuine market trade received for this pair.'});
        continue;
      }
      if (!force && !this.crypto && now - (this.lastScans.get(key) ?? 0) < settings.frequency*1000) {
        if (this.lastSignals.has(key)) ranked.push(this.lastSignals.get(key));
        continue;
      }
      this.lastScans.set(key, now);
      const bars = this.candles(key,now);
      const previous = this.lastSignals.get(key);
      const bar=bars.at(-1)?.time;
      const spread=tick.ask>=tick.bid && tick.bid>0 ? 100*(tick.ask-tick.bid)/tick.price : null;
      const bookState=spread===null?'missing':spread>0.35?'wide':'normal';
      const revision=this.ledger.barRevisions.get(key)??0;
      const adaptive=this.crypto&&settings.qualityMode;
      const cacheKey=[revision,bookState,dayOf(tick.time),adaptive,settings.strategies.join('|')].join(':');
      let cached=this.technicalCache.get(key);
      if (cached?.key!==cacheKey) {
        cached={key:cacheKey,result:analyze(bars,tick,settings.strategies,dayOf,adaptive),
          trend:this.crypto?fiveMinuteTrend(bars,now):null, marketTrend:this.crypto?fiveMinuteTrend(bars,now,15):null};
        this.technicalCache.set(key,cached);
      }
      const result={...cached.result};
      if (result.indicators) result.indicators={...result.indicators,spread};
      const trend=cached.trend?.time && now-cached.trend.time>=600000
        ? {state:'STALE',reason:'The newest complete 5-minute candle is stale.'} : cached.trend;
      if (bars.length && now - bars.at(-1).time > 180000) Object.assign(result, { action: 'SKIP', reason: 'Completed candles are stale.' });
      const session = this.instrumentSession(instrument,tick,now);
      const marketTrend=cached.marketTrend?.time&&now-cached.marketTrend.time>=1800000
        ? {state:'STALE',reason:'The newest complete 15-minute candle is stale.'}:cached.marketTrend;
      let selection;
      if (spot) {
        selection=spotEntries(result.indicators,trend,marketTrend,tick,settings.spotStrategies,settings.strategyMode);
        if (!bars.length || now-bars.at(-1).time>180000) {
          selection={matches:[],signals:[],code:'missing_history',reason:'No recent completed 1-minute candles.'};
        }
        const match=selection.matches.find(candidate=>this.validated(instrument,candidate.strategy))??selection.matches[0];
        Object.assign(result,match?{strategy:match.strategy,action:'BUY',reason:match.strategy+' matched its entry rules.'}
          :{action:'SKIP',strategy:null,reason:selection.reason});
      }
      const quality=spot||result.action!=='BUY'||!this.crypto?'':adaptive?qualityGate(result,trend,marketTrend,tick)
        :trend.state!=='BULLISH'?trend.reason:'';
      const entry=result.action==='BUY'?this.ledger.assessEntry(tick,instrument,now):null;
      const plan = result.action!=='BUY'?null:entry?.reason?.startsWith('MINIMUM ORDER VALUE NOT MET')?entry:quality?{reason:quality}
        : !session || now>=session.end-300000 ? {reason:'Entry window closed for this instrument.'}
        : this.entryAttempts.has(key)&&this.entryAttempts.get(key)===bar ? {reason:'An entry was already submitted for this 1-minute candle.'}
        : entry?.qty&&!this.validated(instrument,result.strategy)
          ? {code:'unvalidated_strategy',reason:'This pair and strategy have not passed forward validation for the selected mode and allocation.',estimate:entry}
          : entry;
      const signal={ ...instrument, ...result, price: tick.price, time: now,trend:trend?.state, marketTrend:marketTrend?.state,
        marketTime: tick.time, bar, plan,eligible:!!plan?.qty,minimum,matched:!!selection?.matches.length,
        strategyChecks:selection?.signals,rejectionCode:!plan?.qty&&(plan?.code??selection?.code??(plan?'risk_controls':null)),
        entryStatus:plan?.qty ? 'Eligible · '+result.reason : plan?.reason??result.reason,
        risk: plan?.reason || (plan ? 'Estimated loss at stop ₹' + plan.risk.toFixed(2) : 'No new exposure'),
        entry: result.reason, exit: plan?.qty ? 'Stop ₹' + plan.stop + ' · Target ₹' + plan.target : null };
      if (result.action==='BUY' && plan?.reason) signal.action='SKIP';
      if (signal.matched && this.lastMatchedBars.get(key)!==bar) {
        this.lastMatchedBars.set(key,bar);
        this.detectedSpotSignals++;
      }
      ranked.push(signal);
      this.lastSignals.set(key,signal);
      if (previous?.action!==signal.action || (spot?previous?.rejectionCode!==signal.rejectionCode:previous?.entryStatus!==signal.entryStatus) ||
          signal.eligible && previous.bar!==bar) {
        state.signals.push(signal);
        this.ledger.log(signal.symbol+' '+signal.action+' · '+signal.entryStatus,signal.action,now);
      }
    }
    ranked.sort((a,b)=>Number(b.eligible)-Number(a.eligible) || Number(!!b.matched)-Number(!!a.matched)
      || (b.score??0)-(a.score??0));
    this.opportunities=ranked;
    if (spot) {
      const counts=Object.fromEntries(rejectionCodes.map(code=>[code,0]));
      const pairs=ranked.map(row=>{
        const codes=new Set(row.rejectionCode?[row.rejectionCode]:[]);
        if (row.minimum?.amount>allocation) codes.add('minimum_order');
        if (row.minimum?.amount>this.ledger.state.cash) codes.add('insufficient_capital');
        for (const code of codes) counts[code]=(counts[code]??0)+1;
        const subscription=this.feed.diagnostics?.subscriptions?.[row.providerKey??row.key];
        return {key:row.key,symbol:row.symbol,eligible:row.eligible,matched:row.matched,
          reason:row.entryStatus,minimum:row.minimum,codes:[...codes],subscription,strategyChecks:row.strategyChecks,
          expectedNet:(row.plan?.estimate??row.plan)?.reward,roundTripCost:(row.plan?.estimate??row.plan)?.roundTrip};
      });
      this.scanDiagnostics={mode:settings.strategyMode,counts,pairs,detected:this.detectedSpotSignals,valid:pairs.filter(row=>row.eligible).length,
        rejected:pairs.filter(row=>row.matched&&!row.eligible).length};
    } else this.scanDiagnostics=null;
  }
  control(action, now = Date.now()) {
    if (action === 'START') {
      if (!this.feed.connected || !this.feed.latest || now - this.feed.latest > 15000) {
        const detail=this.feed.diagnostics?.connectionError || this.feed.diagnostics?.restError || this.feed.diagnostics?.wsError || this.feed.status;
        throw new Error((this.feed.connecting?'Connecting to market data. ':'Market data disconnected or stale. ') + (detail??'Waiting for a fresh trade.'));
      }
      if (!(this.crypto ? this.session('COINDCX',now) : ['NSE','BSE'].some(exchange => this.session(exchange,now)))) throw new Error('Market closed or session unverified.');
      if (this.ledger.state.emergency && Object.keys(this.ledger.state.positions).length) throw new Error('Emergency exits are pending.');
      if (Object.values(this.ledger.state.positions).some(p=>p.pendingExit?.startsWith('Daily '))) throw new Error('Daily limit exits are pending.');
      const risk = this.ledger.risk(now);
      if (risk) throw new Error(risk);
    }
    const modes = { START: 'RUNNING', STOP: 'STOPPED', SCAN: 'SCAN ONLY', EMERGENCY: 'EMERGENCY' };
    if (!Object.hasOwn(modes, action)) throw new Error('Unknown agent command.');
    this.ledger.command(modes[action],now);
    if (action === 'START') {
      this.monitor(now,true);
      this.trade(now);
    }
  }
  candles(key,now) {
    return this.ledger.candles(key,now).filter(bar=>!this.feed.label || (bar.source ?? 'Upstox V3')===this.feed.label);
  }
  snapshot(now = Date.now()) {
    const s = this.ledger.state;
    const calendar = this.marketCalendar(now);
    const openWindow = calendar.sessions.some(row => row.start <= now && row.end > now);
    const market = this.crypto ? 'CRYPTO · 24/7' : ['NSE','BSE'].some(exchange => this.session(exchange,now)) ? 'MARKET OPEN'
      : !calendar.day || openWindow && !this.feed.connected ? 'SESSION UNVERIFIED' : 'MARKET CLOSED';
    const live = this.feed.latest && now-this.feed.latest <= 15000 && (this.crypto || market === 'MARKET OPEN');
    const recent = this.feed.lastUpdate && now-this.feed.lastUpdate <= 120000;
    const status = !this.feed.connected ? this.feed.connecting?'CONNECTING':'DATA DISCONNECTED'
      : live ? 'LIVE' : recent && (this.crypto||openWindow) ? 'DELAYED' : 'STALE';
    const instruments = [...this.instruments.values()].filter(i=>this.crypto === (i.marketType==='crypto')).map(instrument => {
      const streaming = this.ticks.get(instrument.key);
      const saved = this.ledger.quotes.get(instrument.key);
      const tick = streaming && (!saved || streaming.time >= saved.time) ? streaming : saved;
      const bars = this.candles(instrument.key,now);
      const fresh = isFresh(streaming,now) && !!this.session(instrument.exchange,now);
      const signal = this.lastSignals.get(instrument.key);
      const price=tick?.price ?? bars.at(-1)?.close;
      const window=instrument.marketType==='crypto' ? bars.filter(bar=>bar.time>=now-3600000) : [];
      const change=tick?.change ?? (window.length && price ? 100*(price/window[0].open-1) : null);
      const volume=tick?.volume ?? (window.length ? window.reduce((sum,bar)=>sum+bar.volume,0) : null);
      return { ...instrument, price, time: tick?.time ?? bars.at(-1)?.time,
        source: tick?.source ?? bars.at(-1)?.source ?? (bars.length ? 'Upstox candles' : null),
        change, volume, momentum: signal?.indicators?.momentum, signal: signal?.action,
        fresh, series: bars.slice(-36).map(b => b.close), candles:bars.slice(-120),
        liveCandle:fresh ? this.liveCandles.get(instrument.key) : null };
    });
    const fresh = instruments.filter(i => i.fresh && i.change != null);
    const breadth = fresh.length ? fresh.filter(i => i.change > 0).length/fresh.length*100 : null;
    const signals = [...this.lastSignals.values()].filter(s => now-s.time <= 180000);
    const metrics = {
      breadth, bull: average(fresh.map(i => Math.max(0,i.change))), bear: average(fresh.map(i => Math.max(0,-i.change))),
      volume: average(signals.flatMap(s => s.indicators ? [s.indicators.relativeVolume] : [])),
      volatility: average(signals.flatMap(s => s.indicators ? [100*s.indicators.atr/s.price] : [])),
      buy: average(signals.flatMap(s => s.action === 'BUY' ? [s.score] : [])),
      sell: Object.values(s.positions).some(p => p.pendingExit) ? 100 : null
    };
    const performance={};
    const grossWin=s.trades.reduce((total,t)=>total+Math.max(0,t.pnl),0);
    const grossLoss=s.trades.reduce((total,t)=>total+Math.max(0,-t.pnl),0);
    const fees=s.trades.reduce((total,t)=>total+t.fee,0);
    const wallet=this.ledger.wallet(now);
    for (const t of s.trades) {
      const row=performance[t.strategy]??={count:0,pnl:0,wins:0,gains:0,losses:0,fees:0,peak:s.startingCapital,drawdown:0};
      row.count++;
      row.pnl=money(row.pnl+t.pnl);
      row.wins+=Number(t.pnl>0);
      row.gains+=Math.max(0,t.pnl);
      row.losses+=Math.max(0,-t.pnl);
      row.fees+=t.fee;
      const equity=s.startingCapital+row.pnl;
      row.peak=Math.max(row.peak,equity);
      row.drawdown=Math.max(row.drawdown,100*(row.peak-equity)/row.peak);
    }
    const fills=new Map(s.orders.filter(o=>o.status==='FILLED').map(o=>[o.id,o]));
    const feeRows=[...fills.values()].map(order=>{
      const gross=order.gross??money(order.fill*order.qty);
      const recorded=order.feeBreakdown;
      const legacyCrypto=order.marketType==='crypto'&&!recorded;
      const commission=recorded?.commission??(legacyCrypto?money(gross*0.005):null);
      return {id:order.id,symbol:order.symbol,side:order.side,time:order.updated,qty:order.qty,gross,price:order.fill,
        cashImpact:money((order.side==='SELL'?gross:-gross)-order.fee-(recorded?.tds??0)),
        liquidity:recorded?.liquidity??(legacyCrypto?'LEGACY':'—'),commission,
        gst:recorded?.gst??(legacyCrypto?money(order.fee-commission):null),
        total:order.fee,tds:recorded?.tds??null};
    });
    const volume=feeRows.reduce((sum,row)=>sum+row.gross,0);
    const tradeAnalysis=s.trades.slice(-80).reverse().map(t=>{
      const buy=fills.get(t.id), sell=fills.get(t.exitId);
      const gross=money(money(t.exit*t.qty)-money(t.entry*t.qty));
      return {id:t.exitId,symbol:t.symbol,strategy:t.strategy,reason:t.reason,qty:t.qty,entry:t.entry,exit:t.exit,
        gross,fee:t.fee,entryFee:buy?.fee??t.entryFee,exitFee:sell?.fee??money(t.fee-t.entryFee),net:t.pnl,
        slippage:buy?.slippage!=null&&sell?.slippage!=null?money(buy.slippage+sell.slippage):null};
    });
    return { time: now, uptime:Math.floor(Math.max(0,now-this.started)/1000), mode: s.mode, tradeCount:s.trades.length,
      scanCycles:this.scanCycles, startedTradingAt:s.startedTradingAt, stoppedTradingAt:s.stoppedTradingAt,lastTradeAt:s.lastFillTime,
      opportunities:this.opportunities.slice(0,5),noTradeReason:this.noTradeReason,
      scanDiagnostics:this.scanDiagnostics,validationResults:this.validation?.filter(row=>row.mode===s.settings.strategyMode)??[],
      estimatedTrade:this.opportunities.find(o=>o.plan?.qty)?.plan??this.opportunities.find(o=>o.plan?.estimate)?.plan.estimate,
      validatedStrategies:this.validation?.filter(row=>row.approved).length??0,dailyLimits:this.ledger.dailyLimits(now),
      allocation:this.ledger.allocation(now),tradeAnalysis,
      feeMode:'Realistic Exchange Fee', feeRows:feeRows.slice(-80).reverse(),
      feeStats:{commission:money(feeRows.reduce((sum,row)=>sum+(row.commission??0),0)),
        gst:money(feeRows.reduce((sum,row)=>sum+(row.gst??0),0)),tds:s.tdsWithheld??0,
        gross:money(s.trades.reduce((sum,t)=>sum+money(t.exit*t.qty)-money(t.entry*t.qty),0)),
        net:wallet.realized,feePct:volume?100*wallet.fees/volume:null},
      strategyStats:{expectancy:s.trades.length?money(wallet.realized/s.trades.length):null,
        profitFactor:grossLoss?grossWin/grossLoss:grossWin? '∞':null,averageCost:s.trades.length?money(fees/s.trades.length):null},
      monitoring:this.feed.connected ? 'ACTIVE' : this.feed.connecting?'CONNECTING':'DISCONNECTED',
      scannedCount:instruments.filter(i=>i.fresh && this.lastScans.has(i.key)).length,
      lastMarketUpdate:Math.max(this.feed.lastUpdate ?? 0,...instruments.map(i=>i.time ?? 0)),
      settings: s.settings, configured: !!this.token, feed: { ...this.feed, health: status },
      market, universe:this.universe(), next: this.crypto?null:calendar.sessions.filter(s => s.start > now).sort((a,b) => a.start-b.start)[0],
      instruments, metrics, wallet: this.ledger.wallet(now), decision: s.signals.at(-1),
      signals: s.signals.slice(-80), signalCount: s.signals.length, orders: s.orders.slice(-80),
      positions: Object.values(s.positions), trades: s.trades.slice(-80), performance, daily: s.daily,
      history: s.equity.slice(-400), logs: s.logs.slice(-100), risk: this.protection };
  }
}
