import React, { useEffect, useRef, useState } from 'react';

export const indexSymbols = [
  ['NSE:NIFTY','NIFTY 50'],
  ['NSE:BANKNIFTY','BANK NIFTY'],
  ['BSE:SENSEX','SENSEX']
];
const titles = { chart:'Advanced candlestick chart', tape:'Market ticker tape', overview:'Market overview',
  heatmap:'Indian stock heatmap', technical:'Technical analysis', screener:'Stock screener', symbol:'Symbol information' };

export function Widget({ name, symbol = '', universe = [], onStatus = () => {} }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const report = useRef(onStatus);
  report.current = onStatus;
  const [status,setStatus] = useState('loading');
  const watchlist = universe.join(',');
  const query = new URLSearchParams({ symbol,watchlist });
  const origin = location.protocol+'//localhost:'+location.port;
  const src = origin+'/widgets/'+name+'?'+query.toString();
  useEffect(() => {
    let received = false;
    setStatus('loading');
    report.current('loading');
    const receive = event => {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow ||
          event.data?.type !== 'tradeguard-tradingview' || event.data.widget !== name) return;
      if (!['loaded','unavailable'].includes(event.data.state)) return;
      received = true;
      setStatus(event.data.state);
      report.current(event.data.state);
    };
    window.addEventListener('message',receive);
    const timer = setTimeout(() => {
      if (received) return;
      setStatus('unavailable');
      report.current('unavailable');
    },17000);
    return () => { window.removeEventListener('message',receive); clearTimeout(timer); };
  },[name,src]);
  return <div className={'tv-frame tv-'+name} data-status={status}>
    <iframe key={src} ref={frame} title={'TradingView · '+titles[name]} sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer" src={src}/>
    {status === 'unavailable' && <a className="tv-fallback" target="_blank" rel="noreferrer"
      href={symbol ? 'https://www.tradingview.com/chart/?symbol='+encodeURIComponent(symbol) : 'https://www.tradingview.com/markets/stocks-india/'}>Open on TradingView ↗</a>}
  </div>;
}

function ProviderCandles({ instrument }) {
  const bars = instrument?.candles ?? [];
  if (!bars.length) return <div className="empty">Connect an authorized data provider to see completed candles for this instrument.</div>;
  const width=720, height=270, margin=32;
  const high=Math.max(...bars.map(bar=>bar.high)), low=Math.min(...bars.map(bar=>bar.low));
  const y=price=>margin+(height-2*margin)*(high-price)/(high-low||1);
  const step=(width-2*margin)/bars.length;
  const stamp = new Intl.DateTimeFormat('en-IN',{ timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short' });
  return <div className="provider-candles">
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Completed provider candlesticks">
      {[0,.25,.5,.75,1].map(p=><line className="gridline" key={p} x1={margin} x2={width-margin} y1={y(low+(high-low)*p)} y2={y(low+(high-low)*p)}/>)}
      {bars.map((bar,i)=>{
        const x=margin+step*(i+.5), color=bar.close>=bar.open?'var(--green)':'var(--red)';
        return <g key={bar.time}><title>{stamp.format(bar.time)} IST · O {bar.open} H {bar.high} L {bar.low} C {bar.close}</title>
          <line x1={x} x2={x} y1={y(bar.high)} y2={y(bar.low)} stroke={color}/>
          <rect x={x-step*.29} width={step*.58} y={y(Math.max(bar.open,bar.close))}
            height={Math.max(1,Math.abs(y(bar.open)-y(bar.close)))} fill={color}/></g>;
      })}
    </svg>
    <small>{bars.at(-1).source ?? 'Authorized provider'} · Completed 1-minute candles · Last {stamp.format(bars.at(-1).time)} IST</small>
  </div>;
}

export function TradingViewDeck({ universe, instruments, symbol, setSymbol, onStatus }) {
  const restricted = symbol.startsWith('NSE:');
  const instrument = instruments.find(row=>row.exchange+':'+row.symbol===symbol);
  return <section className="tv-deck" id="market-charts" aria-labelledby="tradingview-title">
    <header className="tv-header">
      <div><h2 id="tradingview-title">Market charts</h2><p>TradingView embeds offer end-of-day BSE data. NSE charts are available on TradingView itself.</p></div>
      <div className="chart-controls">
        {indexSymbols.map(([value,label])=><button key={value} className={symbol===value?'selected':''}
          aria-pressed={symbol===value} onClick={()=>setSymbol(value)}>{label}</button>)}
        <label>Equity <select aria-label="Display equity chart" value={universe.includes(symbol)?symbol:''}
          onChange={e=>e.target.value && setSymbol(e.target.value)}>
          <option value="">Select instrument</option>{universe.map(value=><option key={value}>{value}</option>)}
        </select></label>
      </div>
    </header>
    <div className="tv-top">
      <div className="panel"><header><h2>{restricted?'Provider candlesticks':'Advanced chart'}</h2><span>{symbol}</span></header>
        <div hidden={restricted}><Widget name="chart" symbol={restricted?'BSE:SENSEX':symbol} onStatus={onStatus}/></div>
        {restricted && <><div className="chart-restriction"><span>TradingView restricts NSE data in embeds.</span>
          <a href={'https://www.tradingview.com/chart/?symbol='+encodeURIComponent(symbol)} target="_blank" rel="noreferrer">Open {symbol.split(':')[1]} on TradingView ↗</a></div>
          <ProviderCandles instrument={instrument}/></>}
      </div>
      <div className="tv-side">
        <div className="panel"><header><h2>Symbol information</h2></header>{restricted?<div className="chart-restriction">
          <span>{symbol}</span><a href={'https://www.tradingview.com/chart/?symbol='+encodeURIComponent(symbol)} target="_blank" rel="noreferrer">View on TradingView ↗</a>
        </div>:<Widget name="symbol" symbol={symbol}/>}</div>
        <div className="panel"><header><h2>Technical analysis</h2></header><Widget name="technical" symbol={symbol}/></div>
      </div>
    </div>
    <div className="tv-bottom">
      {['overview','heatmap','screener'].map(name=><div className="panel" key={name}>
        <header><h2>{titles[name]}</h2></header><Widget name={name} universe={name==='overview'?universe:[]}/></div>)}
    </div>
  </section>;
}
