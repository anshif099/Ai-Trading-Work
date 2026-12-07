export const spotModes=['CONSERVATIVE','BALANCED','AGGRESSIVE'];
export const spotStrategies=['Momentum breakout','EMA trend following','VWAP pullback','RSI reversal','Volume breakout','Support and resistance'];

export function spotEntries(indicators,trend5,trend15,tick,enabled,mode) {
  const skip=(code,reason)=>({code,reason,matches:[]});
  if (!enabled.length) return skip('disabled_strategies','All spot entry strategies are disabled.');
  if (!spotModes.includes(mode)) return skip('configuration','The spot strategy mode is invalid.');
  if (!indicators) return skip('missing_history','Waiting for completed 1-minute indicator history.');
  const i=indicators;
  const spread=tick.bid>0&&tick.ask>=tick.bid?100*(tick.ask-tick.bid)/tick.price:null;
  if (spread===null || !(tick.askQuantity>0&&tick.bidQuantity>0)) return skip('low_liquidity','No fresh two-sided order book with visible quantity.');
  const spreadLimit=mode==='CONSERVATIVE'?0.25:0.35;
  if (spread>spreadLimit) return skip('high_spread','Bid–ask spread '+spread.toFixed(3)+'% exceeds '+spreadLimit+'%.');
  const strict=mode==='CONSERVATIVE', fast=mode==='AGGRESSIVE';
  const minVolume=strict?1:fast?0.4:0.65;
  if (i.relativeVolume<minVolume) return skip('insufficient_volume','Relative volume '+i.relativeVolume.toFixed(2)+'× is below '+minVolume+'×.');
  if (i.volatility>1.8) return skip('strategy_conditions','One-minute ATR exceeds the volatility ceiling.');
  if (trend5.state==='STALE'||trend5.state==='WARMING UP') return skip('missing_history',trend5.reason);
  if (!fast&&(trend15.state==='STALE'||trend15.state==='WARMING UP')) return skip('missing_history',trend15.reason);
  if (trend15.state==='BEARISH') return skip('strategy_conditions','The 15-minute downtrend blocks long entries.');
  if (strict&&(trend5.state!=='BULLISH'||trend15.state!=='BULLISH')) return skip('strategy_conditions','Conservative mode requires both 5- and 15-minute uptrends.');
  const breakout=i.breakout&&tick.price>=i.resistance;
  const trending=trend5.state==='BULLISH';
  const aligned=i.ema9>i.ema21&&i.ema21>i.ema50;
  const momentum=i.macd>i.macdSignal;
  const aboveVwap=i.vwap&&i.close>i.vwap;
  const continuation=trending||fast&&trend5.state==='NEUTRAL';
  const nearSupport=i.close-i.support<=2*i.atr && i.close>=i.support;
  const rules=[
    [continuation&&breakout&&i.momentum>(fast ? 0.08 : 0.15)&&i.rsi>=52,'Needs a held breakout, positive momentum and RSI ≥ 52.'],
    [continuation&&aligned&&momentum,'Needs 5-minute support, aligned EMAs and MACD confirmation.'],
    [continuation&&aboveVwap&&i.previousLow<=i.vwap+i.atr&&i.close>i.previousClose,'Needs a VWAP retest and a rising close above VWAP.'],
    [trend5.state!=='BEARISH'&&i.rsiPrevious<(fast?39:35)&&i.rsi>i.rsiPrevious&&i.close>i.previousClose,'Needs RSI recovery and a higher close outside a downtrend.'],
    [continuation&&breakout&&i.relativeVolume>=(fast?1.25:1.6),'Needs a confirmed breakout on elevated relative volume.'],
    [trend5.state!=='BEARISH'&&nearSupport&&i.close>i.previousClose&&i.close<i.resistance,'Needs a higher close near support with room to resistance.']
  ];
  const signals=spotStrategies.flatMap((strategy,index)=>enabled.includes(strategy)
    ? [{strategy,matched:!!rules[index][0],reason:rules[index][1]}]:[]);
  const confirmed=!(strict&&(!aligned||!momentum||!aboveVwap||i.rsi<50));
  const matches=confirmed?signals.filter(row=>row.matched):[];
  if (!matches.length) return {matches,signals,code:'strategy_conditions',
    reason:confirmed?(i.falseBreakout||i.breakout&&!breakout?'Price did not hold above resistance.':'No enabled spot strategy matched.')
      :'Conservative EMA, MACD, VWAP or RSI confirmation failed.'};
  return {matches,signals,code:null,reason:matches.map(match=>match.strategy).join(', ')+' matched independently.'};
}
