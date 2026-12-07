import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { strategies } from './strategy.mjs';
import { spotStrategies } from './spot-strategy.mjs';

const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', dateStyle: 'short' });
export const dayOf = time => dateFormat.format(time);
export const money = n => Math.round(n * 100) / 100;
export const defaults = {
  startingCapital: 1000, maxPositions: 2, maxRisk: 10,
  dailyTrades: 10, allocationPct:1, minNetRR:2, qualityMode:false, stop:0.8,target:3,trailing:0.8,
  cooldown: 20, lossStreak: 2, frequency: 10, autoScan: true, sound: false,
  provider:'None',marketMode:'crypto',cryptoStop:1,cryptoTarget:6,strategies,
  strategyMode:'BALANCED',spotStrategies,cryptoWatchlistSize:50,
  universe: ['NSE:SBIN','NSE:ITC','NSE:TATAPOWER','NSE:ONGC','NSE:COALINDIA',
    'NSE:NTPC','NSE:POWERGRID','NSE:BHEL','NSE:IOC','NSE:NHPC','NSE:PNB','NSE:CANBK']
};
function fresh(capital) {
  return { cash: capital, startingCapital: capital, orders: [], positions: {}, trades: [],
    signals: [], logs: [], equity: [], daily: {}, mode: 'STOPPED', emergency: false };
}

// Cash equity intraday model. BSE transaction charges are a configurable estimate by scrip group.
export function charges(gross, side, exchange, bseRate = 0.00375) {
  const brokerage = Math.min(20, 0.001 * gross);
  const exchangeFee = gross * (exchange === 'BSE' ? bseRate / 100 : 0.0000307);
  const sebi = gross * 0.000001;
  const ipft = gross * (exchange === 'NSE' ? 0.000001 : 0);
  const tax = gross * (side === 'SELL' ? 0.00025 : 0.00003);
  return money(brokerage + exchangeFee + sebi + ipft + tax + 0.18 * (brokerage + exchangeFee + ipft));
}
const INR_SPOT_RATES={MAKER:0.005,TAKER:0.005};
export function spotCharges(gross,side,liquidity) {
  const rate=INR_SPOT_RATES[liquidity];
  if (rate==null) throw new Error('Choose a supported spot execution type.');
  const commission=money(gross*rate);
  const gst=money(gross*rate*0.18);
  return {model:'Realistic Exchange Fee',tier:'CoinDCX General INR spot',liquidity,rate,
    commission,gst,fee:money(commission+gst),tds:side==='SELL'?money(gross*0.01):0};
}
const tradeFee = (gross,side,instrument,settings) => instrument.marketType==='crypto'
  ? spotCharges(gross,side,'TAKER').fee : charges(gross,side,instrument.exchange,settings.bseRate);
const buyPrice = tick => Math.ceil(tick.ask * 100.05) / 100;
const sellPrice = tick => Math.floor(tick.bid * 99.95) / 100;
const pending = (state, side) => state.orders.filter(order => order.status === 'PENDING' && order.side === side);
export const isFresh = (tick, now) => !!tick?.live && tick.time <= now + 3000 && now - tick.time <= 15000 &&
  tick.feedTime <= now + 3000 && now - tick.feedTime <= 15000;

export class Ledger {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive (id INTEGER PRIMARY KEY, archived INTEGER, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS candles (key TEXT, time INTEGER, json TEXT NOT NULL, PRIMARY KEY(key,time));
      CREATE TABLE IF NOT EXISTS market_quotes (key TEXT PRIMARY KEY, time INTEGER NOT NULL, json TEXT NOT NULL);`);
    const previous = this.db.prepare('SELECT json FROM state WHERE id=1').get();
    this.state = previous ? JSON.parse(previous.json) : { ...fresh(1000), settings: structuredClone(defaults) };
    this.state.settings = { ...defaults,...this.state.settings };
    this.save = this.db.prepare('INSERT INTO state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json');
    this.putBar = this.db.prepare('INSERT INTO candles VALUES(?,?,?) ON CONFLICT(key,time) DO UPDATE SET json=excluded.json WHERE candles.json<>excluded.json');
    this.getBars = this.db.prepare('SELECT json FROM candles WHERE key=? AND time<=? ORDER BY time DESC LIMIT 600');
    this.barCache = new Map();
    this.barRevisions = new Map();
    this.putQuote = this.db.prepare('INSERT INTO market_quotes VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET time=excluded.time,json=excluded.json WHERE excluded.time>=market_quotes.time');
    this.quotes = new Map(this.db.prepare('SELECT key,json FROM market_quotes').all().map(row => [row.key,JSON.parse(row.json)]));
    this.dirtyQuotes = new Map();
    this.verify();
    if (previous && pending(this.state, 'BUY').length) this.cancel('BUY', 'Restart requires a new signal.');
    if (previous) {
      if (this.state.mode==='RUNNING') this.state.stoppedTradingAt=Date.now();
      this.state.mode=this.state.emergency?'EMERGENCY':'STOPPED';
      this.state.lastFillTime??=this.state.orders.findLast(order=>order.status==='FILLED')?.updated;
    }
    this.commit();
  }
  verify() {
    const { orders, positions, startingCapital, cash } = this.state;
    const fills = orders.filter(order => order.status === 'FILLED');
    const balance = fills.reduce((total, order) => total + (order.side === 'BUY' ? -1 : 1) * money(order.fill * order.qty) - order.fee - (order.feeBreakdown?.tds??0), startingCapital);
    const shares = {};
    for (const order of fills) shares[order.key] = (shares[order.key] || 0) + (order.side === 'BUY' ? order.qty : -order.qty);
    const keys = new Set([...Object.keys(shares), ...Object.keys(positions)]);
    const tds=money(fills.reduce((sum,order)=>sum+(order.feeBreakdown?.tds??0),0));
    if (money(balance) !== cash || cash < 0 || tds!==(this.state.tdsWithheld??0) ||
      [...keys].some(key => Math.abs((shares[key] || 0) - (positions[key]?.qty || 0)) > 1e-10)) {
      throw new Error('Paper ledger reconciliation failed. Back up and review the SQLite database.');
    }
  }
  commit() { this.save.run(JSON.stringify(this.state)); }
  log(message, level = 'INFO', time = Date.now()) {
    this.state.logs.push({ time, message, level });
  }
  candles(key, now) {
    const cutoff=now-60000;
    if (!this.barCache.has(key)) {
      this.barCache.set(key,this.getBars.all(key,cutoff).reverse().map(row=>JSON.parse(row.json)));
    }
    const cached=this.barCache.get(key);
    return cached.at(-1)?.time>cutoff ? cached.filter(bar=>bar.time<=cutoff) : cached;
  }
  storeQuote(tick) {
    const prior = this.quotes.get(tick.key);
    if (prior && prior.time >= tick.time) return;
    const { key,price,time,source,change,volume } = tick;
    const quote = { key,price,time,source,change,volume };
    this.quotes.set(key,quote);
    this.dirtyQuotes.set(key,quote);
  }
  flushQuotes() {
    if (!this.dirtyQuotes.size) return;
    this.db.exec('BEGIN');
    try {
      for (const [key,quote] of this.dirtyQuotes) this.putQuote.run(key,quote.time,JSON.stringify(quote));
      this.db.exec('COMMIT');
      this.dirtyQuotes.clear();
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  storeBars(key, bars, now) {
    if (!bars.length) return;
    this.db.exec('BEGIN');
    try {
      let changed=false;
      for (const bar of bars) {
        if (bar.time + 60000 <= now && [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite)
          && bar.close > 0 && bar.low > 0 && bar.high >= bar.low && bar.volume >= 0) {
          if (this.putBar.run(key,bar.time,JSON.stringify(bar)).changes) changed=true;
        }
      }
      this.db.exec('COMMIT');
      if (changed) {
        this.barCache.delete(key);
        this.barRevisions.set(key,(this.barRevisions.get(key)??0)+1);
      }
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  wallet(now) {
    const s = this.state;
    const positions = Object.values(s.positions);
    const invested = positions.reduce((total, p) => total + p.entry * p.qty, 0);
    const marked = positions.reduce((total, p) => total + p.mark * p.qty, 0);
    const realized = money(s.trades.reduce((total, t) => total + t.pnl, 0));
    const wins = s.trades.filter(t => t.pnl > 0).length, losses = s.trades.filter(t => t.pnl < 0).length;
    const equity = money(s.cash + marked + (s.tdsWithheld??0));
    const all = money(equity - s.startingCapital);
    const base = s.daily[dayOf(now)]?.base ?? s.lastEquity ?? s.equity.at(-1)?.equity ?? s.startingCapital;
    return { starting: s.startingCapital, cash: s.cash, invested: money(invested), equity, today: money(equity - base),
      all, realized, unrealized: money(all - realized), wins, losses,
      totalLoss:money(s.trades.reduce((total,t)=>total + Math.max(0,-t.pnl),0)),
      winRate: s.trades.length ? 100 * wins / s.trades.length : 0, drawdown: s.drawdown ?? 0,
      fees: money(s.orders.filter(o => o.status === 'FILLED').reduce((sum,o) => sum + o.fee, 0)) };
  }
  sample(now, force = false) {
    const s = this.state, day = dayOf(now), wallet = this.wallet(now);
    s.daily[day] ??= { base:s.lastEquity ?? s.equity.at(-1)?.equity ?? s.startingCapital,entries:0 };
    s.lastEquity=wallet.equity;
    s.peak = Math.max(s.peak ?? s.startingCapital, wallet.equity);
    s.drawdown = Math.max(s.drawdown ?? 0, 100*(s.peak-wallet.equity)/s.peak);
    s.daily[day].pnl = wallet.today;
    if (force || !s.equity.length || now - s.equity.at(-1).time >= 30000) {
      s.equity.push({ time: now, equity: wallet.equity, pnl: wallet.all });
    }
  }
  risk(now, includeReservations = true) {
    const s = this.state, c = s.settings, day = dayOf(now);
    const daily=this.dailyLimitReason(now);
    if (daily) return daily;
    if ((s.daily[day]?.entries ?? 0) + (includeReservations ? pending(s,'BUY').length : 0) >= c.dailyTrades) return 'Daily entry limit reached.';
    const recent = s.trades.slice(-c.lossStreak);
    if (recent.length === c.lossStreak && recent.every(p => p.pnl < 0) &&
      now - recent.at(-1).exitTime < c.cooldown*60000) return 'Consecutive-loss cooldown active.';
    return '';
  }
  dailyLimits(now) {
    const day=dayOf(now);
    return this.state.dailyLimits?.day===day ? this.state.dailyLimits : {day,profit:null,loss:null};
  }
  dailyLimitReason(now) {
    const limits=this.dailyLimits(now), pnl=this.wallet(now).today;
    if (limits.triggered) return limits.triggered;
    if (limits.loss!=null && pnl<=-limits.loss) return 'Daily loss limit reached.';
    if (limits.profit!=null && pnl>=limits.profit) return 'Daily profit target reached.';
    return '';
  }
  enforceDailyLimits(now) {
    const s=this.state;
    if (s.dailyLimits && s.dailyLimits.day!==dayOf(now)) delete s.dailyLimits;
    const reason=this.dailyLimitReason(now);
    if (!reason || s.dailyLimits.triggered) return reason;
    s.dailyLimits.triggered=reason;
    for (const p of Object.values(s.positions)) p.pendingExit=reason;
    this.cancel('SELL',reason,now);
    this.command('RISK PAUSED',now);
    this.log(reason+' Open positions await valid prices.','RISK',now);
    this.commit();
    return reason;
  }
  allocation(now) {
    return Math.floor((this.wallet(now).equity*this.state.settings.allocationPct)+1e-8)/100;
  }
  minimumOrder(tick,instrument) {
    if (instrument.marketType!=='crypto') return null;
    if (!(tick?.ask>0)) return {amount:instrument.minNotional,estimated:false};
    const price=buyPrice(tick), step=instrument.quantityStep;
    const qty=Math.ceil(Math.max(instrument.minQuantity,instrument.minNotional/price)/step-1e-9)*step;
    const gross=money(price*qty);
    return {amount:money(gross+spotCharges(gross,'BUY','TAKER').fee),estimated:true};
  }
  cancel(side, reason, now = Date.now()) {
    for (const order of pending(this.state, side)) Object.assign(order, { status: 'CANCELLED', reason, updated: now });
  }
  expire(now, isOpen) {
    for (const order of pending(this.state,'BUY')) {
      if (now >= order.expires || !isOpen(order.exchange)) {
        Object.assign(order, { status: 'CANCELLED', reason: 'Entry expired or session closed.', updated: now });
        this.log(order.symbol + ' paper entry cancelled. No eligible fill.', 'WARN', now);
      }
    }
  }
  command(mode, now = Date.now()) {
    const s = this.state;
    if (mode==='RUNNING' && s.mode!=='RUNNING') {
      s.startedTradingAt=now;
      s.stoppedTradingAt=null;
    } else if (mode!=='RUNNING' && s.mode==='RUNNING') {
      s.stoppedTradingAt=now;
    }
    if (mode !== 'RUNNING') this.cancel('BUY', 'Agent mode changed.', now);
    if (mode === 'EMERGENCY') {
      this.cancel('SELL', 'Replaced by emergency exit.', now);
      s.emergency = Object.keys(s.positions).length > 0;
      for (const p of Object.values(s.positions)) p.pendingExit = 'Emergency stop';
    }
    s.mode = mode;
    this.log(mode === 'EMERGENCY' ? 'Emergency stop. Open positions await executable ticks.' : 'Agent mode ' + mode, 'INFO', now);
    this.commit();
  }
  plan(tick, instrument, available, price = buyPrice(tick), maxQty = Infinity, now = tick.time) {
    const c = this.state.settings;
    const crypto = instrument.marketType === 'crypto';
    if (!Number.isFinite(price)||!(tick.bid>0&&tick.ask>=tick.bid)) return {code:'low_liquidity',reason:'No executable two-sided order book.'};
    if ((tick.ask-tick.bid)/tick.price>0.0035) return {code:'high_spread',reason:'Bid–ask spread exceeds 0.35%.'};
    const stop = Math.floor(price * (1 - (crypto?c.cryptoStop:c.stop)/100)*100) / 100;
    const target = Math.ceil(price * (1 + (crypto?c.cryptoTarget:c.target)/100)*100) / 100;
    if (stop <= 0) return { reason: 'Stop falls below the minimum executable price.' };
    const spread=tick.ask-tick.bid;
    const stopFill=sellPrice({bid:stop-spread/2});
    if (stopFill<=0) return {reason:'Stop falls below the minimum executable price.'};
    const fee = (gross, side) => tradeFee(gross,side,instrument,c);
    const step=crypto?instrument.quantityStep:1;
    const rate=crypto?INR_SPOT_RATES.TAKER*1.18:0;
    const cap=Math.min(this.allocation(now),available);
    const units=Math.floor(Math.min(maxQty,cap/(price*(1+rate)))/(step)+1e-9);
    const riskPerUnit=price*(1+rate)-stopFill*(1-rate);
    const maxUnits=crypto?Math.min(units,Math.floor((c.maxRisk+0.02)/(riskPerUnit*step))):units;
    const minQty=crypto?Math.max(instrument.minQuantity,instrument.minNotional/price):1;
    const minUnits=Math.ceil(minQty/step-1e-9);
    const smallest=money(price*minUnits*step);
    const required=money(smallest+fee(smallest,'BUY'));
    if (required>this.allocation(now)) {
      return { code:'minimum_order',reason:crypto?'MINIMUM ORDER VALUE NOT MET · Required ₹'+required.toFixed(2)+
        ' including entry fees. Allocation ₹'+this.allocation(now).toFixed(2)+'.':'Whole-share cost exceeds available allocation.' };
    }
    if (units<minUnits || required>cap) return {code:'insufficient_capital',reason:'Required ₹'+required.toFixed(2)+
      ' including entry fees. Free cash after reservations ₹'+available.toFixed(2)+'.'};
    const targetFill=sellPrice({bid:target-spread/2});
    // Crypto sizing is linear. Bound any downward search needed for paise rounding.
    const lowerBound=crypto?Math.max(minUnits,maxUnits-32):minUnits;
    let rejection={code:'risk_reward',reason:'Estimated stop loss exceeds the configured risk budget.'};
    for (let count=maxUnits;count>=lowerBound;count--) {
      const qty=Number((count*step).toFixed(12));
      const gross=money(price*qty), exitGross=money(stopFill*qty), targetGross=money(targetFill*qty);
      const cost=money(gross+fee(gross,'BUY'));
      const risk=money(cost-exitGross+fee(exitGross,'SELL'));
      const reward=money(targetGross-fee(targetGross,'SELL')-cost);
      if (!(tick.askQuantity>=qty&&tick.bidQuantity>=qty)) {
        rejection={code:'low_liquidity',reason:'Visible bid or ask quantity is below the rounded order size.'};
      } else if (reward<=0) {
        rejection={code:'insufficient_net_profit',reason:'Estimated net profit is '+reward.toFixed(2)+' INR after fees and modeled execution costs.'};
      } else if (risk>c.maxRisk || risk<=0 || reward<c.minNetRR*risk) {
        rejection={code:'risk_reward',reason:'Estimated risk ₹'+risk.toFixed(2)+' / net reward ₹'+reward.toFixed(2)+
          '. Requires at least '+c.minNetRR+':1 and at most ₹'+c.maxRisk.toFixed(2)+' downside.'};
      } else if (cost>cap) {
        rejection={code:'insufficient_capital',reason:'Rounded order including fees exceeds the allowed investment.'};
      }
      if (cost<=cap && risk<=c.maxRisk && risk>0 && reward>=c.minNetRR*risk && tick.askQuantity>=qty && tick.bidQuantity>=qty) {
        const entryFee=fee(gross,'BUY'), exitFee=fee(targetGross,'SELL');
        const exitAtCost=crypto?(cost+.01)/(1-rate):cost+fee(cost+fee(cost,'SELL'),'SELL')+.01;
        const breakEven=Math.ceil(exitAtCost/qty*100)/100;
        return {qty,price,exitPrice:targetFill,stop,target,reserve:cost,risk,entryFee,exitFee,roundTrip:money(entryFee+exitFee),
          spread,slippage:money(Math.max(0,price-tick.ask)*qty+Math.max(0,target-spread/2-targetFill)*qty),
          estimatedTds:crypto?spotCharges(targetGross,'SELL','TAKER').tds:0,
          grossReward:money(targetGross-gross),reward,netRR:reward/risk,breakEven};
      }
    }
    return rejection;
  }
  submit(tick, instrument, strategy, now) {
    const s = this.state;
    if (s.mode !== 'RUNNING' || s.emergency) return 'Agent entries disabled.';
    const plan=this.assessEntry(tick,instrument,now);
    if (plan.gate) return plan.reason;
    const order = { ...instrument, ...plan, id: randomUUID(), side: 'BUY', strategy, time: now,
      tickTime: tick.time, expires: now + 30000, status: plan.reason ? 'REJECTED' : 'PENDING' };
    s.orders.push(order);
    return plan.reason || 'Paper limit order pending a subsequent tick.';
  }
  assessEntry(tick,instrument,now) {
    const s=this.state, buys=pending(s,'BUY');
    if (s.positions[tick.key] || buys.some(order=>order.key===tick.key)) return {reason:'Position or entry already exists.',gate:true};
    const risk=this.risk(now);
    if (risk) return {reason:risk,gate:true};
    if (Object.keys(s.positions).length+buys.length>=s.settings.maxPositions) return {reason:'Maximum positions reached.'};
    const available=money(s.cash-buys.reduce((sum,order)=>sum+order.reserve,0));
    return this.plan(tick,instrument,available,undefined,undefined,now);
  }
  tick(tick, instrument, session, now) {
    const s = this.state, c = s.settings;
    const p = s.positions[tick.key];
    if (!session || !isFresh(tick, now)) return;
    if (p) {
      p.mark = tick.price;
      this.enforceDailyLimits(now);
      if (!p.breakEven) {
        const cost=money(p.entry*p.qty)+p.entryFee;
        const afterFees=instrument.marketType==='crypto'?(cost+.01)/(1-INR_SPOT_RATES.TAKER*1.18)
          :cost+tradeFee(cost+tradeFee(cost,'SELL',instrument,c),'SELL',instrument,c)+.01;
        p.breakEven=Math.ceil(afterFees/p.qty*100)/100;
        p.initialStop=s.orders.find(order=>order.id===p.id)?.stop??p.stop;
      }
      p.high = Math.max(p.high, tick.price);
      if (c.trailing && p.high > p.entry) p.stop = Math.max(p.stop, Math.floor(p.high*(1-c.trailing/100)*100)/100);
      if (p.breakEven && tick.bid>0 && sellPrice(tick)>=p.breakEven+(p.entry-p.initialStop)) {
        p.stop=Math.max(p.stop,money(p.breakEven/0.9995+(tick.ask-tick.bid)/2+0.01));
      }
      p.pendingExit ||= s.emergency ? 'Emergency stop' : now >= session.end - 300000 ? 'Session close' :
        tick.price <= p.stop ? 'Protective stop' : tick.price >= p.target ? 'Profit target' : '';
      if (p.pendingExit && !pending(s,'SELL').some(order => order.key === tick.key)) {
        s.orders.push({ ...instrument, id: randomUUID(), side: 'SELL', qty: p.qty, time: now,
          tickTime: tick.time, status: 'PENDING', reason: p.pendingExit });
        s.signals.push({ ...instrument, time: now, action: 'SELL', price: tick.price, strategy: p.strategy,
          reason: p.pendingExit, risk: 'Existing position exit' });
        this.log(instrument.symbol + ' SELL · ' + p.pendingExit, 'SELL', now);
      }
    }
    const order = s.orders.find(order => order.key === tick.key && order.status === 'PENDING');
    if (!order || tick.time <= Math.max(order.tickTime, order.time) || tick.feedTime <= order.time ||
      !(tick.lastQuantity > 0) || (instrument.marketType !== 'crypto' && tick.lastQuantity < 1)) return;
    const side = order.side, buying = side === 'BUY';
    const depth = buying ? tick.askQuantity : tick.bidQuantity;
    if (!(depth >= order.qty)) return;
    if (!(tick.bid > 0 && tick.ask >= tick.bid)) return;
    const fill = buying ? buyPrice(tick) : sellPrice(tick);
    if (!(fill > 0)) return;
    const gross=money(fill*order.qty);
    // These orders consume the displayed bid or ask on a later tick.
    // A pending price limit is not evidence of a resting maker fill.
    const feeBreakdown=instrument.marketType==='crypto'?spotCharges(gross,side,'TAKER'):null;
    const fee=feeBreakdown?.fee??tradeFee(gross,side,instrument,c);
    const withheld=feeBreakdown?.tds??0;
    if (buying) {
      if (s.mode !== 'RUNNING' || s.emergency || this.risk(now,false) || now >= session.end-300000 ||
          now >= order.expires || gross + fee > s.cash) {
        Object.assign(order, { status: 'REJECTED', reason: 'Fill failed current risk or cash checks.', updated: now });
        return;
      }
      if (fill > order.price) return;
      const plan = this.plan(tick,instrument,s.cash,fill,order.qty,now);
      if (plan.qty !== order.qty) return;
      const day = dayOf(now);
      s.daily[day] ??= { base: this.wallet(now).equity, entries: 0 };
      s.daily[day].entries++;
      s.cash = money(s.cash - gross - fee);
      s.positions[tick.key] = { ...instrument, id: order.id, entry: fill, qty: order.qty, stop: plan.stop,
        target:plan.target,initialStop:plan.stop,breakEven:plan.breakEven,entryTime:now,entryFee:fee,strategy:order.strategy,mark:tick.price,high:tick.price };
    } else {
      if (!p) {
        Object.assign(order, { status: 'REJECTED', reason: 'No shares available.', updated: now });
        return;
      }
      s.cash=money(s.cash+gross-fee-withheld);
      s.tdsWithheld=money((s.tdsWithheld??0)+withheld);
      s.trades.push({ ...p, exitId: order.id, exit: fill, exitTime: now, fee: money(p.entryFee+fee),
        pnl:money(gross-money(p.entry*p.qty)-p.entryFee-fee),tds:withheld,reason:order.reason });
      delete s.positions[tick.key];
      if (!Object.keys(s.positions).length) s.emergency = false;
    }
    Object.assign(order,{status:'FILLED',fill,gross,fee,feeBreakdown,updated:now,marketTime:tick.time,
      referencePrice:tick.price,bid:tick.bid,ask:tick.ask,slippage:money(Math.abs(fill-(buying?tick.ask:tick.bid))*order.qty)});
    s.lastFillTime=now;
    this.sample(now,true);
    this.log(side + ' ' + order.qty + ' ' + instrument.symbol + ' @ ₹' + fill.toFixed(2), side, now);
  }
  reset(now = Date.now()) {
    this.db.exec('BEGIN');
    const prior = this.state;
    try {
      this.db.prepare('INSERT INTO archive(archived,json) VALUES(?,?)').run(now, JSON.stringify(prior));
      this.state = { ...fresh(1000), settings: prior.settings, instruments: prior.instruments };
      this.log('Previous paper session archived. Wallet reset.', 'INFO', now);
      this.commit();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.state = prior;
      throw error;
    }
  }
}
