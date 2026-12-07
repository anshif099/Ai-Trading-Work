import React,{ useEffect, useRef } from 'react';
import { CandlestickSeries, ColorType, createChart } from 'lightweight-charts';
import type { CandlestickData, ISeriesApi, UTCTimestamp } from 'lightweight-charts';

type Bar={time:number;open:number;high:number;low:number;close:number};
const toBar=(bar:Bar):CandlestickData<UTCTimestamp>=>({
  time:Math.floor(bar.time/1000) as UTCTimestamp,open:bar.open,high:bar.high,low:bar.low,close:bar.close
});
const ist=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false});
const displayTime=time=>typeof time==='number'?ist.format(time*1000):'';
const inr=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'});

export function MarketChart({ instrument, symbol, choices, onSelect, connected }) {
  const element=useRef<HTMLDivElement>(null);
  const chartRef=useRef<ReturnType<typeof createChart>>(null);
  const series=useRef<ISeriesApi<'Candlestick'>>(null);
  const last=useRef({ symbol:'',complete:'',ready:false,partial:0 });
  const candles:Bar[]=instrument?.candles??[];
  const current:Bar|null=instrument?.liveCandle??null;
  useEffect(()=>{
    if (!element.current) return;
    const chart=createChart(element.current,{
      autoSize:true,layout:{ background:{type:ColorType.Solid,color:'#0b151e'},textColor:'#9bb0bd',attributionLogo:true },
      grid:{vertLines:{color:'#172832'},horzLines:{color:'#172832'}},
      timeScale:{timeVisible:true,secondsVisible:false,borderColor:'#26404d',tickMarkFormatter:displayTime},
      rightPriceScale:{borderColor:'#26404d'},
      localization:{timeFormatter:displayTime,priceFormatter:inr.format}
    });
    chartRef.current=chart;
    series.current=chart.addSeries(CandlestickSeries,{
      upColor:'#48e4ac',downColor:'#ff7486',wickUpColor:'#48e4ac',wickDownColor:'#ff7486',
      borderVisible:false,lastValueVisible:true,priceLineVisible:true
    });
    return ()=>{chart.remove();chartRef.current=null;series.current=null;};
  },[]);
  useEffect(()=>{
    const plot=series.current;
    if (!plot) return;
    const complete=JSON.stringify(candles);
    const changed=last.current.symbol!==symbol;
    const rebuilt=changed || complete!==last.current.complete;
    const newer=current && current.time>(candles.at(-1)?.time??0);
    if (rebuilt) {
      plot.setData((newer?[...candles,current]:candles).map(toBar));
      last.current={ symbol,complete,ready:changed?false:last.current.ready,partial:newer?current.time:0 };
    } else if (newer && current.time>=last.current.partial) {
      plot.update(toBar(current));
      last.current.partial=current.time;
    }
    if (!last.current.ready && (candles.length || current)) {
      chartRef.current?.timeScale().fitContent();
      last.current.ready=true;
    }
  },[symbol,candles,current]);
  const name=choices.find(item=>item.value===symbol)?.label??symbol;
  const live=connected && instrument?.fresh;
  return <section className="panel unified-chart">
    <header><h2>Execution price chart</h2><span>{live?'LIVE · '+instrument.source:instrument?.source??'WAITING FOR DATA'}</span></header>
    <div className="chart-toolbar">
      <label>Instrument <select value={symbol} onChange={event=>onSelect(event.target.value)}>
        {choices.map(item=><option value={item.value} key={item.value}>{item.label}</option>)}
      </select></label>
      <strong>{instrument?.price!=null?inr.format(instrument.price):'—'}</strong>
      <span>{instrument?.time?new Date(instrument.time).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})+' IST':'—'}</span>
      <span>{name} · 1m · INR</span>
    </div>
    <div className="unified-canvas" ref={element}/>
    {!candles.length&&!current&&<div className="chart-empty">Waiting for genuine prices and candles from the selected data source.</div>}
  </section>;
}
