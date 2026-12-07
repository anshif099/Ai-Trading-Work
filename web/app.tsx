import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import './terminal.css';
import { TradingViewDeck, Widget } from './tradingview';
import { MarketChart } from './market-chart';

declare const __HOSTED_PREVIEW__: boolean;
const hostedPreview=typeof __HOSTED_PREVIEW__!=='undefined'&&__HOSTED_PREVIEW__;

const INR = new Intl.NumberFormat('en-IN',{ style:'currency', currency:'INR' });
const clock = new Intl.DateTimeFormat('en-IN',{ timeZone:'Asia/Kolkata', hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false });
const dateTime = new Intl.DateTimeFormat('en-IN',{ timeZone:'Asia/Kolkata', dateStyle:'medium',timeStyle:'short' });
const fmt = (n, digits = 2) => n == null ? '—' : Number(n).toFixed(digits);
const rupee = n => n == null ? '—' : INR.format(n);
const time = n => n ? clock.format(n) : '—';
const elapsed = (from,to) => {
  if (!from || !to) return '—';
  const seconds=Math.max(0,Math.floor((to-from)/1000));
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(number=>String(number).padStart(2,'0')).join(':');
};
const sign = n => n > 0 ? 'positive' : n < 0 ? 'negative' : '';
const signalColor = action => action === 'BUY' ? 'positive' : action === 'SELL' ? 'negative' : action === 'SKIP' ? 'warning' : '';
const initial = { mode:'LOADING', feed:{ health:'CONNECTING' }, wallet:{}, metrics:{}, instruments:[], settings:{},
  positions:[], orders:[], trades:[], signals:[], history:[], performance:{}, daily:{}, logs:[] };

function Panel({ title, meta, children, name = '' }) {
  return <section className={'panel ' + name}><header><h2>{title}</h2><span>{meta}</span></header>{children}</section>;
}
function Empty({ children }) { return <div className="empty">{children}</div>; }
function ConnectionDiagnostics({ feed, now, socket }) {
  const diagnostics=feed.diagnostics??{};
  const endpoints=Object.entries(diagnostics.endpoints??{}) as [string,{httpStatus:number|null;message:string}][];
  const failures=[diagnostics.connectionError,diagnostics.wsError,diagnostics.restError,diagnostics.bookError,diagnostics.priceError]
    .filter(Boolean);
  const age=feed.lastUpdate&&now ? Math.max(0,now-feed.lastUpdate) : null;
  return <details className="connection-diagnostics" open>
    <summary>Connection diagnostics <span>{feed.label??(feed.provider==='None'?'No equity provider selected':feed.provider)??'Connecting'}</span></summary>
    <dl className="diagnostics-facts">
      {[
        ['API endpoints',endpoints.length?endpoints.map(([path,response])=>
          <span key={path} title={response.message}>{path.split('/').at(-1)} {response.httpStatus??'ERROR'}</span>
        ):'—'],
        ['Provider WebSocket',diagnostics.websocket??(feed.transport==='WebSocket'&&feed.connected?'CONNECTED':'—')],
        ['Dashboard WebSocket',socket?'CONNECTED':'DISCONNECTED'],
        ['Last successful update',time(feed.lastSuccess)],
        ['Received ticks',feed.ticks??0],
        ['Latest price',feed.marketSymbol?feed.marketSymbol+' · '+rupee(feed.marketPrice):'—'],
        ['Data age',age==null?'—':(age/1000).toFixed(1)+' s'],
        ['Reconnect attempts',(diagnostics.reconnections??0)+(diagnostics.discoveryRetries??0)]
      ].map(([label,value],index)=><div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
    <div className={'diagnostics-message '+(failures.length?'warning':'muted')} aria-live="polite">
      {[...new Set(failures)].join(' · ')||feed.status||'Waiting for the local backend.'}
      {!!diagnostics.missingPairs?.length&&<span> · Unavailable markets: {diagnostics.missingPairs.join(', ')}</span>}
    </div>
  </details>;
}
function Spark({ values, large = false, negative = false }) {
  if (values.length < 2) return large ? <Empty>Waiting for portfolio observations</Empty> : <span>—</span>;
  const min = Math.min(...values), max = Math.max(...values);
  const height = large ? 76 : 22, width = large ? 340 : 78;
  const points = values.map((v,i) => [i*width/(values.length-1), max === min ? height/2 : 3+(height-6)*(max-v)/(max-min)]).map(p => p.join(',')).join(' ');
  return <svg role="img" aria-label={large ? 'Portfolio history' : 'Recent completed candles'} className={negative?'spark negative':'spark'}
    viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none">
    {large && [19,38,57].map(y => <path className="gridline" key={y} d={'M0 '+y+'H'+width}/>)}
    {large && <polygon className="chart-fill" points={'0,'+height+' '+points+' '+width+','+height}/>}
    <polyline points={points} vectorEffect="non-scaling-stroke"/>
  </svg>;
}
function Core({ event, direction, live, mode, volatility, breadth }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const activity = useRef({ event, direction, live, volatility, breadth, at: 0 });
  useEffect(() => {
    if (event !== activity.current.event && live) activity.current.at = performance.now();
    Object.assign(activity.current,{event,direction,live,volatility,breadth});
  },[event,direction,live,volatility,breadth]);
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d')!;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const observer = new ResizeObserver(() => {
      const scale = Math.min(2,devicePixelRatio || 1);
      canvas.width = canvas.clientWidth*scale;
      canvas.height = canvas.clientHeight*scale;
    });
    observer.observe(canvas);
    let id;
    const draw = (t) => {
      const {width:w,height:h} = canvas;
      ctx.clearRect(0,0,w,h);
      const radius = Math.min(w,h)*.43;
      if (radius > 0) {
        const {live,direction,volatility,breadth,at} = activity.current;
        const pulse = live && at ? Math.max(0,1-(t-at)/1300) : 0;
        const angle = motion.matches ? .5 : t * (live ? .00022 + Math.min(.0004,(volatility??0)*.00008) : .00010);
        ctx.save();
        ctx.translate(w/2,h/2);
        const glow = ctx.createRadialGradient(0,0,radius*.1,0,0,radius*1.2);
        glow.addColorStop(0,live && breadth!=null && breadth<40?'#58233863':live?'#0d584963':'#06373e62');
        glow.addColorStop(1,'#04111700');
        ctx.fillStyle=glow;
        ctx.fillRect(-radius*1.25,-radius*1.25,radius*2.5,radius*2.5);
        for (const r of [.32,.61,.83,1]) {
          ctx.lineWidth=1;
          ctx.strokeStyle='#2ca6aa42';
          ctx.setLineDash(r===.83?[2,7]:[]);
          ctx.beginPath();ctx.arc(0,0,radius*r,0,Math.PI*2);ctx.stroke();
        }
        ctx.setLineDash([]);
        for (let ring=0;ring<4;ring++) {
          ctx.save();
          ctx.rotate(ring*Math.PI/4);
          for (let i=0;i<44;i++) {
            const a=i*Math.PI/22 + angle*(ring%2===0?1:-1);
            const x=Math.cos(a)*radius*(.72+ring*.055), y=Math.sin(a)*radius*(.25-ring*.025);
            const active=pulse>.05 && i%5===0;
            ctx.fillStyle=active?(direction==='SELL'?'#ff637b':direction==='BUY'?'#40ffd0':'#71daea'):i%6===0?'#358b99':'#235662';
            ctx.beginPath();ctx.arc(x,y,active?1.8+pulse*2:i%6===0?1.5:.85,0,Math.PI*2);ctx.fill();
            if (i%11===0) {
              ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(-x*.55,y*.25);
              ctx.strokeStyle=active?'#42ebc280':'#339bac28';ctx.stroke();
            }
          }
          ctx.restore();
        }
        ctx.restore();
      }
      id=requestAnimationFrame(draw);
    };
    id=requestAnimationFrame(draw);
    return () => { observer.disconnect(); cancelAnimationFrame(id); };
  },[]);
  return <div className="core"><canvas ref={ref}/><div className="core-label"><b>NEURAL CORE</b><span>{mode}</span></div></div>;
}
function Radar({ metrics }) {
  const axes = [['Bull pressure',metrics.bull,4],['Relative volume',metrics.volume,4],['Buy score',metrics.buy,100],
    ['Volatility',metrics.volatility,3],['Bear pressure',metrics.bear,4],['Breadth',metrics.breadth,100]];
  const vertex = (index,value) => [100+Math.sin(index*Math.PI/3)*value,88-Math.cos(index*Math.PI/3)*value];
  const path = values => values.map((value,i) => vertex(i,value).join(',')).join(' ');
  return <><svg className="radar" viewBox="0 0 200 176" aria-label="Market momentum radar" role="img">
    {[17,34,51,68].map(n => <polygon key={n} points={path(axes.map(()=>n))}/>)}
    {axes.map((axis,i)=> <line key={axis[0]} x1="100" y1="88" x2={vertex(i,68)[0]} y2={vertex(i,68)[1]}/>)}
    {axes.some(a=>a[1]!=null) && <polygon className="radar-data" points={path(axes.map(([,v,m])=>68*Math.min(1,(v??0)/m)))}/>}
    <circle className="radar-origin" cx="100" cy="88" r="3"/>
  </svg><dl className="facts metrics">
    {[...axes,['Sell pressure',metrics.sell,100]].map(([label,value])=><React.Fragment key={label}><dt>{label}</dt><dd>{fmt(value,1)}</dd></React.Fragment>)}
  </dl></>;
}
const walletFields = [['Starting balance','starting'],['Available cash','cash'],['Capital invested','invested'],
 ['Today P&L','today'],['All-time P&L','all'],['Realized P&L','realized'],['Unrealized P&L','unrealized'],
 ['Trading charges','fees'],['Closed trade losses','totalLoss'],['Winning / losing','wins'],['Win rate','winRate'],['Maximum drawdown','drawdown']];
const options = [['Minimum net reward / risk','minNetRR'],
 ['Max positions','maxPositions'],['Max estimated risk','maxRisk'],
 ['Max daily entries','dailyTrades'],['Equity scan interval (s)','frequency'],['Stop-loss (%)','stop'],['Take-profit (%)','target'],
 ['Trailing stop (%)','trailing'],['Cooldown (min)','cooldown'],['Consecutive losses','lossStreak'],['BSE turnover fee (%)','bseRate'],
 ['Crypto stop-loss (%)','cryptoStop'],['Crypto take-profit (%)','cryptoTarget'],['Crypto watchlist size (1–50)','cryptoWatchlistSize']];

const spotStrategyNames=['Momentum breakout','EMA trend following','VWAP pullback','RSI reversal','Volume breakout','Support and resistance'];
const rejectionLabels={
  minimum_order:'Below order minimum', insufficient_capital:'Insufficient cash', stale_data:'Stale trade data',
  high_spread:'High spread', low_liquidity:'Low liquidity', insufficient_volume:'Insufficient volume',
  strategy_conditions:'No strategy match', insufficient_net_profit:'Insufficient net profit',risk_reward:'Risk-to-reward',
  disabled_strategies:'Strategies disabled',missing_history:'Missing candles',configuration:'Invalid configuration',
  unvalidated_strategy:'Historical validation',risk_controls:'Risk controls'
};

function Settings({ data, close, request }) {
  const [draft,setDraft] = useState({...data.settings, bseRate:data.settings.bseRate ?? .00375});
  const [universe,setUniverse] = useState((data.settings.universe||[]).join(', '));
  const [token,setToken]=useState('');
  const [appId,setAppId]=useState('');
  const [apiKey,setApiKey]=useState('');
  const [publicIp,setPublicIp]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const modal=useRef<HTMLDialogElement>(null);
  useEffect(()=>{ modal.current?.showModal(); },[]);
  const run=async (path, value) => {
    setBusy(true);setError('');
    try { await request(path,value);return true; }
    catch(e) { setError(e.message);return false; }
    finally {setBusy(false);}
  };
  return <dialog ref={modal} onCancel={close} aria-labelledby="settings-title"><div className="dialog-head">
    <h2 id="settings-title">Terminal settings</h2><button onClick={close}>Close</button></div>
    <section className="setup"><h3>Optional equity market data</h3>
      <div className="verification"><span>{data.feed.provider??'Provider'} · {data.feed.restVerified?'VERIFIED':'UNVERIFIED'}</span>
        <span>INSTRUMENTS {data.feed.instruments ?? '—'}</span><span>{data.feed.health}</span></div>
      <p>{data.feed.status}. {data.feed.history}</p>
      <p>{draft.provider==='None'?'Select an authorized provider for live NSE/BSE prices. CoinDCX INR spot uses public data without an account.'
        :draft.provider==='Angel One'?'Use the SmartAPI JWT, API key and registered public IPv4 address.'
        :draft.provider==='FYERS'?'Use a FYERS App ID and access token with Market Data permission.'
        :'Use an Upstox read-only Analytics Token.'} Replace expired tokens here.</p>
      <form className="token-row" onSubmit={async e=>{ e.preventDefault();if(await run('/api/connection',{ provider:draft.provider,token,appId,apiKey,publicIp })) {setToken('');setApiKey('');} }}>
        <select value={draft.provider||'None'} aria-label="Equity data provider" onChange={e=>{setToken('');setDraft({...draft,provider:e.target.value});}}>
          {(data.providerNames??['None','Upstox','Angel One','FYERS']).map(name=><option key={name}>{name}</option>)}</select>
        {draft.provider==='FYERS'&&<input aria-label="FYERS App ID" required placeholder="App ID" value={appId} onChange={e=>setAppId(e.target.value)} autoComplete="off"/>}
        {draft.provider==='Angel One'&&<><input aria-label="SmartAPI API key" required type="password" placeholder="API key" value={apiKey} onChange={e=>setApiKey(e.target.value)} autoComplete="off"/>
          <input aria-label="Registered public IPv4" required placeholder="Public IPv4" value={publicIp} onChange={e=>setPublicIp(e.target.value)} autoComplete="off"/></>}
        {draft.provider!=='None'&&<><input aria-label="Market data access token" type="password" placeholder={draft.provider==='Upstox'?'Analytics Token':'Access token'} value={token} onChange={e=>setToken(e.target.value)} autoComplete="off"/>
        <button disabled={busy||!token.trim()} className="primary">Save & verify</button>
        <button type="button" disabled={busy} onClick={()=>run('/api/connection',{ action:'retry',provider:draft.provider })}>Use saved connection</button></>}
        <button type="button" disabled={busy||!data.configured||draft.provider==='None'||draft.provider!==data.settings.provider}
          onClick={()=>run('/api/connection',{ action:'disconnect',provider:draft.provider })}>Disconnect</button>
      </form></section>
    <form onSubmit={async e=>{e.preventDefault();if(await run('/api/settings',{ ...draft, universe:universe.toUpperCase().split(/[\s,]+/).filter(Boolean) }))close();}}>
      <h3>Paper execution & risk</h3>
      <div className="settings-grid">{options.map(([label,key])=><label key={key}>{label}<input required type="number" step="any" value={draft[key]??''}
        onChange={e=>setDraft({...draft,[key]:e.target.valueAsNumber})}/></label>)}</div>
      <h3>Scanner</h3><label>Instrument universe<textarea value={universe} onChange={e=>setUniverse(e.target.value)}/></label>
      <label>Crypto strategy mode <select value={draft.strategyMode??'BALANCED'} onChange={e=>setDraft({...draft,strategyMode:e.target.value})}>
        <option value="CONSERVATIVE">Conservative</option><option value="BALANCED">Balanced</option>
        <option value="AGGRESSIVE">Aggressive · higher risk</option>
      </select></label>
      <div className="checks">{spotStrategyNames.map(strategy=>{
        const selected=draft.spotStrategies??spotStrategyNames;
        return <label key={strategy}><input type="checkbox" checked={selected.includes(strategy)}
          onChange={e=>setDraft({...draft,spotStrategies:e.target.checked?[...selected,strategy]:selected.filter(s=>s!==strategy)})}/>{strategy}</label>;
      })}</div>
      <h3>Equity strategies</h3>
      <div className="checks">{(data.strategyOptions||[]).map(strategy=><label key={strategy}><input type="checkbox" checked={draft.strategies?.includes(strategy)||false}
        onChange={e=>setDraft({...draft,strategies:e.target.checked?[...draft.strategies,strategy]:draft.strategies.filter(s=>s!==strategy)})}/>{strategy}</label>)}
        <label><input type="checkbox" checked={!!draft.sound} onChange={e=>setDraft({...draft,sound:e.target.checked})}/>Sound alerts on fills</label>
      </div>
      {error && <p className="negative" role="alert">{error}</p>}
      <footer><button className="primary" disabled={busy}>Save settings</button></footer>
    </form></dialog>;
}
function Rows({ columns, rows, empty }) {
  return rows.length ? <div className="table-scroll"><table><thead><tr>{columns.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>
    {rows.map(([key,...values])=><tr key={key}>{values.map((value,i)=><td key={i}>{value}</td>)}</tr>)}
  </tbody></table></div> : <Empty>{empty}</Empty>;
}
function ScanDiagnostics({ scan, data }) {
  return <Panel title="Live trading diagnostics" meta={scan.mode==='AGGRESSIVE'?'AGGRESSIVE · HIGHER RISK':scan.mode} name="opportunities-panel">
    <dl className="diagnostics-facts opportunity-facts">
      <div><dt>Agent uptime</dt><dd>{elapsed(data.time-data.uptime*1000,data.time)}</dd></div>
      <div><dt>Matched pair candles since launch</dt><dd>{scan.detected}</dd></div>
      <div><dt>Valid entries this scan</dt><dd>{scan.valid}</dd></div>
      <div><dt>Rejected entry signals this scan</dt><dd>{scan.rejected}</dd></div>
    </dl>
    <dl className="diagnostics-facts opportunity-facts">{Object.entries(scan.counts).map(([code,count])=>
      <div key={code}><dt>{rejectionLabels[code]}</dt><dd>{String(count)}</dd></div>)}</dl>
    <details open><summary>Pair status and rejection reasons</summary>
      <Rows columns={['Pair','WebSocket','Required capital','Entry assessment','Round-trip fees','Expected net']} empty="Waiting for the watchlist."
        rows={scan.pairs.map(pair=>{
          const sub=pair.subscription;
          const trade=sub?.requested&&sub.trade>=Math.max(sub.requested,sub.tradeRequested??0);
          const book=sub?.requested&&sub.book>=sub.requested;
          const candle=sub?.requested&&sub.candle>=sub.requested;
          const channels=[trade&&'trades',book&&'book',candle&&'candles'].filter(Boolean);
          return [pair.key,pair.symbol,channels.length?'Verified · '+channels.join(', '):sub?.requested?'Requested · awaiting data':'Awaiting subscription',
            pair.minimum?rupee(pair.minimum.amount)+(pair.minimum.estimated?' estimated incl. entry fees':' exchange floor'):'—',
            <>{pair.reason}{pair.codes.length>0&&<small className="muted"> · {pair.codes.map(code=>rejectionLabels[code]).join(', ')}</small>}
              {!!pair.strategyChecks?.length&&<details><summary>Strategy checks</summary>{pair.strategyChecks.map(check=>
                <div key={check.strategy}>{check.strategy} · {check.matched?'Matched':check.reason}</div>)}</details>}</>,
            rupee(pair.roundTripCost),rupee(pair.expectedNet)];
        })}/>
    </details>
    <details><summary>Historical strategy performance</summary>
      <Rows columns={['Pair','Strategy','Forward windows','Closed trades','Net after fees','Expectancy per trade','Approval']} empty="No historical validation results loaded."
        rows={(data.validationResults??[]).map(row=>[row.symbol+row.strategy,row.symbol,row.strategy,row.results.length,
          row.results.map(r=>r.closed).join(' / '),row.results.map(r=>rupee(r.net)).join(' / '),
          row.results.map(r=>rupee(r.expectancy)).join(' / '),row.approved?'Approved':row.results.some(r=>r.minimum)?'Below order minimum':'Unapproved'])}/>
    </details>
  </Panel>;
}
function App() {
  const [data,setData]=useState<any>(initial);
  const [open,setOpen]=useState(false);
  const [error,setError]=useState('');
  const [ws,setWs]=useState(false);
  const [busy,setBusy]=useState(false);
  const [riskDraft,setRiskDraft]=useState(null);
  const [symbol,setSymbol]=useState('BSE:SENSEX');
  const [executionSymbol,setExecutionSymbol]=useState('');
  const [showReference,setShowReference]=useState(false);
  const meta=useRef<any>({});
  const tone=useRef<AudioContext|null>(null);
  const lastFill=useRef('');
  useEffect(()=>{
    if (hostedPreview) return;
    let socket,timer,disposed=false;
    const apply = (payload) => {
      if (disposed) return;
      if (payload.csrf) meta.current={csrf:payload.csrf,strategyOptions:payload.strategyOptions,providerNames:payload.providerNames};
      setData({...payload,...meta.current});
    };
    const connect = () => {
      const endpoint=new URL('/stream',location.href);
      endpoint.protocol=location.protocol==='https:'?'wss:':'ws:';
      socket=new WebSocket(endpoint);
      socket.onopen=()=>setWs(true);
      socket.onmessage=e=>apply(JSON.parse(e.data));
      socket.onclose=()=>{if(!disposed){setWs(false);timer=setTimeout(connect,1500);}};
      socket.onerror=()=>socket.close();
    };
    fetch('/api/state').then(r=>{
      if (!r.ok) throw new Error('State unavailable');
      return r.json();
    }).then(apply).catch(()=>{if(!disposed)setError('Local backend unavailable.');});
    connect();
    return ()=>{disposed=true;clearTimeout(timer);socket?.close();};
  },[]);
  const request=async(path,value)=>{
    if (hostedPreview) throw new Error('Trading controls are available in the local terminal.');
    if (!meta.current.csrf) throw new Error('Local session is loading.');
    const response=await fetch(path,{ method:'POST', headers:{ 'Content-Type':'application/json','X-TradeGuard-Token':meta.current.csrf },body:JSON.stringify(value) });
    const result=await response.json();
    if (!response.ok) throw new Error(result.error);
    setData(result);
  };
  const command=async(action)=>{
    setError('');setBusy(true);
    if (data.settings.sound) {
      tone.current ||= new AudioContext();
      void tone.current.resume().catch(()=>{});
    }
    try {
      if (action==='RESET') {
        if (window.confirm('Archive the current session and reset the paper wallet to ₹1,000?')) await request('/api/reset',{ confirm:'RESET PAPER WALLET' });
      } else await request('/api/control',{action});
    } catch(e) {setError(e.message);}
    finally {setBusy(false);}
  };
  useEffect(()=>{
    const fill=data.orders.filter(o=>o.status==='FILLED').at(-1);
    if (!fill || fill.id===lastFill.current) return;
    lastFill.current=fill.id;
    const context=tone.current;
    if (!data.settings.sound || !context || Date.now()-fill.updated>2500) return;
    const oscillator=context.createOscillator(), volume=context.createGain();
    oscillator.frequency.value=fill.side==='BUY'?660:420;
    volume.gain.setValueAtTime(.07,context.currentTime);
    volume.gain.exponentialRampToValueAtTime(.001,context.currentTime+.2);
    oscillator.connect(volume).connect(context.destination);
    oscillator.start();oscillator.stop(context.currentTime+.22);
  },[data.orders,data.settings.sound]);
  const w=data.wallet, f=data.feed, d=data.decision;
  const daily=data.dailyLimits??{};
  const riskValues=riskDraft?.day===daily.day && riskDraft ? riskDraft : {
    day:daily.day,profit:daily.profit??'',loss:daily.loss??'',allocationPct:data.settings.allocationPct??1
  };
  const applyRisk=async(event)=>{
    event.preventDefault();
    const profit=riskValues.profit===''?null:Number(riskValues.profit);
    const loss=riskValues.loss===''?null:Number(riskValues.loss);
    const allocationPct=Number(riskValues.allocationPct);
    if (!window.confirm('Apply these limits and allocation? A reached daily limit cancels entries and queues exits.')) return;
    setError('');setBusy(true);
    try {await request('/api/daily-risk',{profit,loss,allocationPct,confirm:true});setRiskDraft(null);}
    catch(e) {setError(e.message);}
    finally {setBusy(false);}
  };
  const live=ws && f.health==='LIVE';
  const monitoring=ws && data.monitoring==='ACTIVE';
  const entered = data.positions.length || data.orders.some(order=>order.side==='BUY'&&order.status==='PENDING');
  const tradingStatus = data.mode === 'RUNNING' ? live ? entered?'RUNNING':'RUNNING — SCANNING FOR OPPORTUNITIES' : 'WAITING FOR FRESH MARKET DATA'
    : ['RISK PAUSED','EMERGENCY'].includes(data.mode) ? data.mode : 'STOPPED';
  const universe = data.settings.universe ?? [];
  const crypto=data.settings.marketMode==='crypto';
  const marketSymbols=data.universe??universe;
  const chartSymbol=marketSymbols.includes(executionSymbol)?executionSymbol:marketSymbols[0]??'';
  const selectedInstrument=data.instruments.find(i=>i.exchange+':'+i.symbol===chartSymbol);
  const choices=marketSymbols.map(value=>({value,label:crypto?value.split(':')[1]+'/INR':value}));
  const changeMarket=async mode=>{
    setBusy(true);setError('');
    try { await request('/api/market',{mode}); }
    catch(e) {setError(e.message);}
    finally {setBusy(false);}
  };
  const latestFill = data.orders.filter(o=>o.status==='FILLED').at(-1);
  const freshFill = latestFill && data.time-latestFill.updated < 5000 ? latestFill : null;
  const currentSignal = d && data.time-d.time < 5000 ? d : null;
  const uptime = data.uptime == null ? '—' : Math.floor(data.uptime/3600)+'h '+Math.floor(data.uptime%3600/60)+'m '+data.uptime%60+'s';
  const latest=data.instruments.filter(i=>i.fresh).length;
  const marks=Object.fromEntries(data.instruments.map(i=>[i.key,i]));
  const rows=[
    ...data.positions.map(p=>[p.id,p.id.slice(0,8),p.symbol,'BUY',p.qty,rupee(p.entry),'—',rupee(p.mark),rupee(p.stop),rupee(p.target),rupee(p.entryFee),rupee((p.mark-p.entry)*p.qty-p.entryFee),time(p.entryTime),p.pendingExit?'PENDING EXIT':'OPEN']),
    ...data.trades.slice().reverse().map(p=>[p.exitId,p.exitId.slice(0,8),p.symbol,'SELL',p.qty,rupee(p.entry),rupee(p.exit),rupee(marks[p.key]?.price),rupee(p.stop),rupee(p.target),rupee(p.fee),<span className={sign(p.pnl)}>{rupee(p.pnl)}</span>,time(p.exitTime),'CLOSED']),
    ...data.orders.filter(o=>o.status!=='FILLED').reverse().map(o=>[o.id,o.id.slice(0,8),o.symbol,o.side,o.qty??'—',rupee(o.price),'—',rupee(marks[o.key]?.price),rupee(o.stop),rupee(o.target),'—','—',time(o.updated??o.time),<span title={o.reason}>{o.status}</span>])
  ];
  return <main>
    <div className="mast"><div className="identity"><div className="brand-mark">TG</div><div><h1>TradeGuard <b>AI</b></h1><p>Autonomous Market Intelligence</p></div></div>
      <div className="mast-status"><span className="status cyan">{crypto?'CRYPTO · INR SPOT':'INDIAN EQUITIES'}</span>
      <span className={'status '+(live?'positive':'warning')}><i/>{hostedPreview?'HOSTED PREVIEW':ws?f.health:'DASHBOARD DISCONNECTED'}</span>
      <span className="status cyan">PAPER · INR</span><button disabled={hostedPreview} onClick={()=>setOpen(true)}>Connection & settings</button></div></div>
    {hostedPreview&&<div className="feed-note" role="status">
      This hosted preview shows the dashboard layout. Market monitoring, paper trading, and wallet history are available in the local terminal.
      <a href="http://127.0.0.1:8787/">Open local TradeGuard →</a>
    </div>}
    <div className="intelligence">
      {[['Market monitoring',ws?data.monitoring??'CONNECTING':'DISCONNECTED'],['Exchange',data.market??'UNVERIFIED'],['IST · UTC+05:30',time(data.time)],
        ['Data source',f.label??(f.provider==='None'?'UNSELECTED':f.provider)??'—'],['Data transport',f.transport??'—'],['Market data',ws?f.health:'DISCONNECTED'],
        ['Fresh scanned pairs',(data.scannedCount??0)+' / '+(crypto?(f.instruments??20):(marketSymbols.length||'—'))],['Last market update',time(data.lastMarketUpdate)],
        ['Signals detected',crypto?(data.scanDiagnostics?.detected??'—'):(data.signalCount??'—')],['Paper execution',tradingStatus],['Chart engine','LIGHTWEIGHT CHARTS'],
        ['Open positions',data.positions.length],['Total trades',data.tradeCount??'—'],['Net P&L',rupee(w.all)],['System uptime',uptime]]
        .map(([label,value])=><div key={label}><small>{label}</small><strong>{value}</strong></div>)}
    </div>
    <div className="market-mode"><span>Asset class</span>
      <button disabled={busy||hostedPreview} aria-pressed={!crypto} onClick={()=>changeMarket('equities')}>Indian equities</button>
      <button disabled={busy||hostedPreview} aria-pressed={crypto} onClick={()=>changeMarket('crypto')}>Cryptocurrency · CoinDCX</button>
    </div>
    <div className="controls"><div className="buttons">
      <button className="primary" disabled={busy||hostedPreview} onClick={()=>command('START')}>▶ Start trading</button>
      <button disabled={busy||hostedPreview} onClick={()=>command('STOP')}>■ Stop trading</button>
      <button className="danger" disabled={busy||hostedPreview} onClick={()=>command('EMERGENCY')}>Emergency stop</button>
      <button disabled={busy||hostedPreview} onClick={()=>command('RESET')}>Reset demo</button>
    </div><form className="daily-risk-controls" onSubmit={applyRisk}>
      {[['Profit target (₹)','profit'],['Loss limit (₹)','loss'],['Allocation (%)','allocationPct']].map(([label,key])=><label key={key}>{label}
        <input disabled={hostedPreview} type="number" min="0.01" max={key==='allocationPct'?'100':'1000000'} step="0.01" required={key==='allocationPct'}
          value={riskValues[key]} placeholder="Disabled" onChange={e=>setRiskDraft({...riskValues,[key]:e.target.value})}/></label>)}
      <button disabled={busy||hostedPreview}>Apply settings</button>
    </form><span className="control-note">{data.next ? 'Next session · '+data.next.exchange+' '+dateTime.format(data.next.start)+' IST' : f.status}</span></div>
    {!hostedPreview && !monitoring && !crypto && <div className="feed-note">{f.provider==='None'
      ? 'Live NSE/BSE automation requires an authorized data feed. Cryptocurrency is a separate account-free mode.' : f.status}
      {!crypto&&<button onClick={()=>setOpen(true)}>Equity data settings</button>}</div>}
    {error && <div role="alert" className="alert">{error}</div>}
    <ConnectionDiagnostics feed={f} now={data.time} socket={ws}/>
    <div className="primary-grid">
      <Panel title="Market momentum radar" meta={latest?'FRESH WATCHLIST':'AWAITING FEED'} name="radar-panel"><Radar metrics={data.metrics}/></Panel>
      <Panel title="Virtual wallet" meta="INR · PAPER" name="wallet-panel"><div className="equity"><small>PORTFOLIO EQUITY</small><strong>{rupee(w.equity)}</strong></div><dl className="facts">
        {walletFields.map(([label,key])=><React.Fragment key={key}><dt>{label}</dt><dd className={['today','all','realized','unrealized'].includes(key)?sign(w[key]):''}>
          {key==='wins'?(w.wins??'—')+' / '+(w.losses??'—'):['winRate','drawdown'].includes(key)?fmt(w[key],1)+'%':rupee(w[key])}
        </dd></React.Fragment>)}</dl></Panel>
      <Panel title="TradeGuard Neural Agent" meta={live?'MARKET LINK ACTIVE':'MARKET LINK IDLE'} name="core-panel">
        <Core event={[f.latest,currentSignal?.time,freshFill?.updated].join(':')} direction={freshFill?.side??currentSignal?.action} live={live}
          mode={live?'MARKET MONITORING':data.market==='MARKET CLOSED'?'MARKET CLOSED':'FEED IDLE'}
          volatility={data.metrics.volatility} breadth={data.metrics.breadth}/>
        <div className="core-foot"><span><i/> Market feed</span><span><i/> Strategy engine</span><span><i/> Paper ledger</span></div>
      </Panel>
      <Panel title="AI decision engine" meta="DETERMINISTIC" name="decision-panel">{d?<div className="decision">
        <div className="decision-top"><b>{d.symbol}</b><span className={signalColor(d.action)}>{d.action}</span></div>
        <dl className="facts"><dt>Price / IST</dt><dd>{rupee(d.price)} / {time(d.marketTime??d.time)}</dd><dt>Strategy</dt><dd>{d.strategy??'—'}</dd>
          <dt>Regime</dt><dd>{d.regime??'—'}</dd><dt>5-minute trend</dt><dd>{d.trend??'—'}</dd><dt>Rule score</dt><dd>{d.score==null?'—':d.score+' / 100'}</dd></dl>
        <p>{d.reason}</p><p className="muted">Entry · {d.entry??'—'}<br/>Exit · {d.exit??'—'}<br/>Risk · {d.risk??'—'}{d.execution&&<><br/>Order · {d.execution}</>}</p>
        {d.indicators && <details><summary>Technical indicators</summary><dl className="facts">{Object.entries(d.indicators).map(([k,v])=><React.Fragment key={k}><dt>{k}</dt><dd>{typeof v==='boolean'?String(v):fmt(v)}</dd></React.Fragment>)}</dl></details>}</div>
        : <Empty>Waiting for eligible market data and completed candles.</Empty>}</Panel>
      <Panel title="Top five opportunities" meta={crypto?'1M ENTRIES · 5M AND 15M TRENDS':'EQUITY SCANNER'} name="opportunities-panel">
        <dl className="diagnostics-facts opportunity-facts">
          <div><dt>{data.stoppedTradingAt?'Last run duration':'Elapsed since Start'}</dt><dd>{elapsed(data.startedTradingAt,data.stoppedTradingAt??data.time)}</dd></div>
          <div><dt>Since last fill</dt><dd>{elapsed(data.lastTradeAt,data.time)}</dd></div>
          <div><dt>Scan cycles</dt><dd>{(data.scanCycles??0).toLocaleString('en-IN')}</dd></div>
          <div><dt>Historical candles loaded</dt><dd>{f.historyLoaded??0} / {f.instruments??(crypto?20:marketSymbols.length)}</dd></div>
        </dl>
        <div className="opportunity-reason" role="status">{data.noTradeReason??'Waiting for market data.'}</div>
        <Rows columns={['Pair','1m decision','5m trend','15m trend','Score','Strategy','Entry assessment']} empty="Waiting for the watchlist."
          rows={(data.opportunities??[]).map(candidate=>[candidate.key,candidate.symbol,
            <span className={signalColor(candidate.action)}>{candidate.action}</span>,candidate.trend??'—',candidate.marketTrend??'—',candidate.score??'—',candidate.strategy??'—',
            candidate.reason&&candidate.reason!==candidate.entryStatus?<span title={candidate.reason}>{candidate.entryStatus}</span>:candidate.entryStatus])}/>
      </Panel>
      {crypto&&data.scanDiagnostics&&<ScanDiagnostics scan={data.scanDiagnostics} data={data}/>}
      <MarketChart instrument={selectedInstrument} symbol={chartSymbol} choices={choices} onSelect={setExecutionSymbol} connected={ws}/>
      <Panel title="Market heatmap" meta={crypto?'CRYPTO INR SPOT':'CASH EQUITIES'} name="heat-panel"><Rows columns={['Symbol','Price',crypto?'1h Δ %':'Δ %',crypto?'1h vol.':'Vol.','Mom.','1m trend','Signal','Source / IST']}
        empty="Verify the provider to load the instrument universe." rows={data.instruments.map(i=>[i.key,
          <button className="symbol symbol-button" onClick={()=>{setExecutionSymbol(i.exchange+':'+i.symbol);document.querySelector('.unified-chart')?.scrollIntoView();}}>{i.symbol}<small>{i.exchange}</small></button>,rupee(i.price),
          <span className={'heat '+sign(i.change)}>{fmt(i.change)}</span>,i.volume==null?'—':Intl.NumberFormat('en-IN',{notation:'compact'}).format(i.volume),
          fmt(i.momentum),<Spark values={i.series} negative={i.change<0}/>,<span className={signalColor(i.signal)}>{i.signal??'—'}</span>,
          i.source?<span title={dateTime.format(i.time)}>{i.source} · {time(i.time)}</span>:'—'])}/></Panel>
      <Panel title="Paper trade execution" meta={data.positions.length+' OPEN'} name="execution-panel">
        <Rows columns={['Trade ID','Symbol','Side','Qty','Entry','Exit','Mark','Stop','Target','Fees','Net P&L','IST','Status']} rows={rows} empty="No paper orders or positions."/>
      </Panel>
      <Panel title="Portfolio equity" meta={rupee(w.equity)} name="chart-panel"><Spark values={data.history.map(x=>x.equity)} large/></Panel>
      <Panel title="Net profit & loss" meta={rupee(w.all)} name="chart-panel"><Spark values={data.history.map(x=>x.pnl)} large negative={w.all<0}/></Panel>
      <Panel title="Trading activity" meta="IST · 30 DAYS" name="activity-panel"><div className="activity">
        {Array.from({length:30},(_,i)=>{
          const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',dateStyle:'short'}).format((data.time??Date.now())-(29-i)*86400000);
          const value=data.daily[day];
          return <span key={day} className={value?.entries?'active':''} title={day+' · '+(value?.entries??0)+' entries · '+rupee(value?.pnl)}>{day.slice(-2)}</span>;
        })}</div></Panel>
      <Panel title="Strategy performance" meta="CLOSED TRADES" name="performance-panel"><Rows columns={['Strategy','Trades','Net P&L','Win %','Expectancy','Profit factor','Avg cost']} empty="No closed paper trades." rows={Object.entries(data.performance).map(([k,v]:any)=>[k,k,v.count,<span className={sign(v.pnl)}>{rupee(v.pnl)}</span>,fmt(100*v.wins/v.count,1),rupee(v.pnl/v.count),v.losses?fmt(v.gains/v.losses):v.gains?'∞':'—',rupee(v.fees/v.count)])}/></Panel>
      <Panel title="Signal history" meta={String(data.signalCount??0)} name="signal-panel"><Rows columns={['IST','Symbol','Decision','Rule score','Reason']} empty="No evaluated signals." rows={data.signals.slice().reverse().map((s,i)=>[s.time+s.key+i,time(s.time),s.symbol,<span className={signalColor(s.action)}>{s.action}</span>,s.score??'—',s.reason])}/></Panel>
      <Panel title="Risk monitoring" meta="ENTRY GATES" name="risk-panel"><dl className="facts"><dt>Feed gate</dt><dd className={live?'positive':'warning'}>{live?'READY':'BLOCKED'}</dd>
        <dt>Daily loss limit</dt><dd>{daily.loss==null?'Disabled':rupee(daily.loss)}</dd><dt>Daily profit target</dt><dd>{daily.profit==null?'Disabled':rupee(daily.profit)}</dd>
        <dt>Daily net P&L</dt><dd>{rupee(w.today)}</dd><dt>Allocation</dt><dd>{data.settings.allocationPct??1}% · {rupee(data.allocation)}</dd>
        <dt>Estimated next trade charges</dt><dd>{rupee(data.estimatedTrade?.roundTrip)}</dd>
        <dt>Estimated entry total</dt><dd>{rupee(data.estimatedTrade?.reserve)}</dd>
        <dt>Estimated entry / exit price</dt><dd>{rupee(data.estimatedTrade?.price)} / {rupee(data.estimatedTrade?.exitPrice)}</dd>
        <dt>Estimated entry fee</dt><dd>{rupee(data.estimatedTrade?.entryFee)}</dd>
        <dt>Estimated exit fee</dt><dd>{rupee(data.estimatedTrade?.exitFee)}</dd>
        <dt>Estimated sell TDS</dt><dd>{rupee(data.estimatedTrade?.estimatedTds)}</dd>
        <dt>Quoted spread / modeled slippage</dt><dd>{rupee(data.estimatedTrade?.spread)} / {rupee(data.estimatedTrade?.slippage)}</dd>
        <dt>Next break-even sell price</dt><dd>{rupee(data.estimatedTrade?.breakEven)}</dd>
        <dt>Estimated gross reward</dt><dd>{rupee(data.estimatedTrade?.grossReward)}</dd>
        <dt>Estimated net reward</dt><dd>{rupee(data.estimatedTrade?.reward)}</dd>
        <dt>Estimated maximum loss</dt><dd>{rupee(data.estimatedTrade?.risk)}</dd>
        <dt>Estimated net reward / risk</dt><dd>{data.estimatedTrade?.netRR==null?'—':fmt(data.estimatedTrade.netRR)+':1'}</dd>
        <dt>Risk / trade</dt><dd>{rupee(data.settings.maxRisk)}</dd><dt>Today’s entries</dt><dd>{data.daily[new Intl.DateTimeFormat('en-CA',{ timeZone:'Asia/Kolkata',dateStyle:'short' }).format(data.time??Date.now())]?.entries??0} / {data.settings.dailyTrades??'—'}</dd>
        <dt>Minimum net reward / risk</dt><dd>{data.settings.minNetRR??2}:1</dd><dt>Pending exits</dt><dd>{data.positions.filter(p=>p.pendingExit).length}</dd></dl>{data.risk&&<div className="alert">{data.risk}</div>}</Panel>
      <Panel title="Agent decision logs" meta="LOCAL JOURNAL" name="logs-panel"><div className="logs">
        {data.logs.length?data.logs.slice().reverse().map((log,i)=><div key={log.time+i}><time>{time(log.time)}</time><b className={signalColor(log.level)||'cyan'}>{log.level}</b><span>{log.message}</span></div>):<Empty>Waiting for agent events.</Empty>}
      </div></Panel>
      <Panel title="Closed trade analysis" meta="PAPER LEDGER" name="opportunities-panel">
        <dl className="diagnostics-facts opportunity-facts">
          <div><dt>Gross realized P&L</dt><dd>{rupee(data.feeStats?.gross)}</dd></div>
          <div><dt>Net realized P&L</dt><dd>{rupee(data.feeStats?.net)}</dd></div>
          <div><dt>Net expectancy</dt><dd>{rupee(data.strategyStats?.expectancy)}</dd></div>
          <div><dt>Profit factor</dt><dd>{data.strategyStats?.profitFactor==='∞'?'∞':fmt(data.strategyStats?.profitFactor)}</dd></div>
          <div><dt>Average round-trip charges</dt><dd>{rupee(data.strategyStats?.averageCost)}</dd></div>
        </dl>
        <Rows columns={['Pair','Strategy','Exit trigger','Gross P&L','Entry fees','Exit fees','Recorded slippage','Net P&L','Analysis']}
          empty="No closed trades." rows={(data.tradeAnalysis??[]).map(t=>[t.id,t.symbol,t.strategy,t.reason,rupee(t.gross),rupee(t.entryFee),rupee(t.exitFee),rupee(t.slippage),rupee(t.net),
            t.gross<0?'Exit price fell below entry. Fees increased the loss.':t.net<0?'Fees exceeded the gross profit.':'Gross result less execution fees.'])}/>
      </Panel>
      <Panel title="Executed fill charges" meta={data.feeMode} name="opportunities-panel">
        <dl className="diagnostics-facts opportunity-facts">
          <div><dt>Spot commission</dt><dd>{rupee(data.feeStats?.commission)}</dd></div>
          <div><dt>Spot GST</dt><dd>{rupee(data.feeStats?.gst)}</dd></div>
          <div><dt>TDS withheld · excluded from buying power</dt><dd>{rupee(data.feeStats?.tds)}</dd></div>
          <div><dt>Fees and GST / traded value</dt><dd>{fmt(data.feeStats?.feePct)}%</dd></div>
          <div><dt>Validated crypto strategy configurations</dt><dd>{data.validatedStrategies??0}</dd></div>
        </dl>
        <Rows columns={['Time','Pair','Side','Liquidity','Quantity','Fill price','Executed value','Commission','GST','Total charges','TDS','Cash change']}
          empty="No executed fills." rows={(data.feeRows??[]).map(o=>[o.id,time(o.time),o.symbol,o.side,o.liquidity,o.qty,
            rupee(o.price),rupee(o.gross),rupee(o.commission),rupee(o.gst),rupee(o.total),rupee(o.tds),rupee(o.cashImpact)])}/>
        <div className="opportunity-reason">Legacy spot fees are split from recorded totals. Historical withholding was unrecorded.</div>
      </Panel>
    </div>
    {!hostedPreview&&<details className="reference-widgets" onToggle={event=>setShowReference(event.currentTarget.open)}>
      <summary>TradingView reference widgets</summary>
      {showReference&&<><div className="market-tape"><Widget name="tape" universe={universe}/></div>
        <TradingViewDeck universe={universe} instruments={data.instruments} symbol={symbol} setSymbol={setSymbol} onStatus={()=>{}}/></>}
    </details>}
    {open && <Settings data={data} close={()=>setOpen(false)} request={request}/>}
  </main>;
}
createRoot(document.getElementById('app')!).render(<App/>);
