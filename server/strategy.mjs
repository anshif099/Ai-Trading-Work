export const strategies = [
  'EMA crossover', 'VWAP momentum', 'Volume breakout', 'Trend following',
  'Pullback entry', 'RSI reversal', 'Support and resistance breakout'
];

const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

function smooth(values, period, alpha = 2 / (period + 1)) {
  if (values.length < period) return [];
  let value = mean(values.slice(0, period));
  return [value, ...values.slice(period).map(next => (value += alpha * (next - value)))];
}

function rsi(closes) {
  const changes = closes.slice(1).map((price, i) => price - closes[i]);
  const gain = smooth(changes.map(value => Math.max(0, value)), 14, 1 / 14).at(-1);
  const loss = smooth(changes.map(value => Math.max(0, -value)), 14, 1 / 14).at(-1);
  return loss ? 100 - 100 / (1 + gain / loss) : gain ? 100 : 50;
}

export function analyze(bars,tick,enabled,dayOf,adaptive=false) {
  if (bars.length < 51) return { action: 'SKIP', reason: 'Awaiting 51 completed one-minute candles.' };
  const closes = bars.map(bar => bar.close);
  const [previous, last] = bars.slice(-2);
  const ema9 = smooth(closes, 9), ema21 = smooth(closes, 21);
  const fast = ema9.at(-1), slow = ema21.at(-1), long = smooth(closes, 50).at(-1);
  const fastMacd = smooth(closes, 12), slowMacd = smooth(closes, 26);
  const macdSeries = slowMacd.map((value, i) => fastMacd[i + 14] - value);
  const macd = macdSeries.at(-1), macdSignal = smooth(macdSeries, 9).at(-1);
  const atr = smooth(bars.slice(1).map((bar, i) =>
    Math.max(bar.high - bar.low, Math.abs(bar.high - closes[i]), Math.abs(bar.low - closes[i]))
  ), 14, 1 / 14).at(-1);
  const session = bars.filter(bar => dayOf(bar.time) === dayOf(tick.time));
  if (!session.length) return { action: 'SKIP', reason: 'Awaiting the first completed candle of this session.' };
  const volume = session.reduce((sum, bar) => sum + bar.volume, 0);
  const vwap = volume ? session.reduce((sum, bar) =>
    sum + (bar.high + bar.low + bar.close) / 3 * bar.volume, 0) / volume : null;
  const window = bars.slice(-21, -1);
  const averageVolume = mean(window.map(bar => bar.volume));
  const relativeVolume = averageVolume > 0 ? last.volume / averageVolume : 0;
  const resistance = Math.max(...window.map(bar => bar.high));
  const support = Math.min(...window.map(bar => bar.low));
  const strength = 100 * (fast - long) / last.close;
  const momentum = 100 * (last.close / closes.at(-6) - 1);
  const spread = tick.ask >= tick.bid && tick.bid > 0 ? 100 * (tick.ask - tick.bid) / tick.price : null;
  const rsiNow = rsi(closes), rsiBefore = rsi(closes.slice(0, -1));
  const breakout = last.close > resistance;
  const regime = relativeVolume < 0.4 || spread === null || spread > 0.35 ? 'LOW LIQUIDITY'
    : atr / last.close > 0.018 ? 'VOLATILE' : Math.abs(strength) > 0.15 ? 'TRENDING' : 'SIDEWAYS';
  const indicators = { ema9: fast, ema21: slow, ema50: long, rsi: rsiNow, macd, macdSignal,
    vwap, atr, relativeVolume, support, resistance, momentum, spread, breakout, trendStrength:strength,
    volatility:100*atr/last.close, turnover:volume*last.close,close:last.close,rsiPrevious:rsiBefore,
    previousLow:previous.low,previousClose:previous.close,
    falseBreakout:last.high>resistance && last.close<=resistance };
  const rules = [
    [ema9.at(-2) <= ema21.at(-2) && fast > slow, 'EMA 9 crossed above EMA 21.'],
    [vwap && previous.close <= vwap && last.close > vwap && momentum > 0, 'Price crossed session VWAP with positive momentum.'],
    [breakout && relativeVolume >= 1.8, 'Price broke resistance on at least 1.8× recent volume.'],
    [regime === 'TRENDING' && fast > slow && slow > long && macd > macdSignal, 'Three EMAs align and MACD exceeds its signal line.'],
    [fast > slow && previous.low <= slow && last.close > fast, 'Price recovered above EMA 9 after a pullback to EMA 21.'],
    [regime === 'SIDEWAYS' && rsiBefore < 30 && rsiNow >= 30, 'RSI recovered above 30 in a sideways regime.'],
    [breakout, 'Completed candle closed above the prior 20-bar high.']
  ];
  const allowed=!adaptive?strategies:regime==='TRENDING'&&strength>0
    ? strategies.filter(name=>name!=='RSI reversal') : regime==='SIDEWAYS'?['RSI reversal','Pullback entry','VWAP momentum']:[];
  const matches = rules.flatMap(([pass, reason], i) => pass && enabled.includes(strategies[i]) && allowed.includes(strategies[i])
    ? [{ strategy: strategies[i], reason }] : []);
  const risk = regime === 'LOW LIQUIDITY' || regime === 'VOLATILE';
  const score = Math.round(Math.min(100, matches.length * 18 + Math.min(20, Math.abs(momentum)*10) +
    Math.min(15, relativeVolume * 5) + Math.min(10, Math.abs(strength)*10) - (spread ?? 0.5)*20));
  const sell = !matches.length && (enabled.includes('EMA crossover') && ema9.at(-2) >= ema21.at(-2) && fast < slow ||
    enabled.includes('Support and resistance breakout') && last.close < support && relativeVolume >= 1);
  return { action: risk ? 'SKIP' : matches.length ? 'BUY' : sell ? 'SELL' : 'HOLD', indicators, regime,
    strategy: matches[0]?.strategy, score: Math.max(0, score),
    reason: risk ? spread === null ? 'No fresh two-sided order book.'
      : spread > 0.35 ? 'Bid–ask spread exceeds 0.35%.'
      : relativeVolume < 0.4 ? 'The last 1-minute candle volume is below 40% of its recent average.'
      : '1-minute ATR exceeds the volatility limit.' : matches[0]?.reason ||
      (sell ? 'Completed candles confirm a bearish crossover or support break. Review any open long position.' : 'No enabled entry rule matched.') };
}

export function fiveMinuteTrend(bars,now,minutes=5) {
  const minute=60000,bucketSize=minutes*minute;
  const grouped=new Map();
  for (const bar of bars) {
    const start=Math.floor(bar.time/bucketSize)*bucketSize;
    if (start+bucketSize>now) continue;
    if (!grouped.has(start)) grouped.set(start,[]);
    grouped.get(start).push(bar);
  }
  const completed=[...grouped].flatMap(([time,group])=>{
    if (group.length!==minutes || !group.every((bar,index)=>bar.time===time+index*minute)) return [];
    return [{time,close:group.at(-1).close}];
  });
  const newest=completed.at(-1);
  if (completed.length<21) return {state:'WARMING UP',reason:'Need 21 complete '+minutes+'-minute candles for trend confirmation.'};
  if (now-newest.time>=2*bucketSize) return {state:'STALE',reason:'The newest complete '+minutes+'-minute candle is stale.'};
  const closes=completed.map(bar=>bar.close);
  const fast=smooth(closes,9).at(-1), slow=smooth(closes,21).at(-1);
  const bullish=newest.close>=fast && fast>slow;
  return {state:bullish?'BULLISH':fast<slow?'BEARISH':'NEUTRAL',fast,slow,time:newest.time,
    reason:bullish?minutes+'-minute close and EMA 9 confirm an uptrend.':'The completed '+minutes+'-minute trend does not confirm a long entry.'};
}

export function qualityGate(result,confirmation,trend,tick) {
  if (result.action!=='BUY') return result.reason;
  if (trend.state==='BEARISH') return '15-minute downtrend. Bearish reversals require separate validation.';
  if (confirmation.state!=='BULLISH') return confirmation.reason;
  if (trend.state!=='BULLISH') return trend.reason;
  const i=result.indicators;
  if (i.falseBreakout || i.breakout&&tick.price<i.resistance) return 'False breakout. Price failed to hold above resistance.';
  if (!(i.ema9>i.ema21&&i.ema21>i.ema50)) return 'EMA 9, 21 and 50 are not aligned.';
  if (i.rsi<50 || i.rsi>82&&i.rsi<i.rsiPrevious) return 'RSI momentum is weak or fading from an overbought level.';
  if (!(i.macd>i.macdSignal && i.vwap && i.close>i.vwap)) return 'MACD or VWAP did not confirm momentum.';
  if (i.relativeVolume<0.8 || i.breakout&&i.relativeVolume<1.5) return 'Volume did not confirm the entry.';
  return '';
}
