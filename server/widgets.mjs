const scriptBase = 'https://s3.tradingview.com/external-embedding/embed-widget-';
const indices = [
  { proName:'NSE:NIFTY', title:'NIFTY 50' },
  { proName:'NSE:BANKNIFTY', title:'BANK NIFTY' },
  { proName:'BSE:SENSEX', title:'SENSEX' }
];
const symbolPattern = /^(?:NSE|BSE):[A-Z0-9&_.-]{1,30}$/;
const shared = { locale:'en',colorTheme:'dark',isTransparent:false };
const definitions = {
  chart: ['advanced-chart','Advanced candlestick chart', ({symbol}) => ({ ...shared, autosize:true,symbol,
    timezone:'Asia/Kolkata', theme:'dark', style:'1', allow_symbol_change:false, hide_side_toolbar:false,
    interval:symbol.startsWith('BSE:') ? 'D' : '5' })],
  tape: ['ticker-tape','Market ticker tape', ({watchlist}) => ({ ...shared,symbols:[...indices,...watchlist],
    displayMode:'adaptive',showSymbolLogo:true })],
  overview: ['market-overview','Market overview', ({watchlist}) => ({ ...shared,width:'100%',height:'100%',
    dateRange:'1D',showChart:true,tabs:[{title:'Indian indices',symbols:indices.map(i=>({s:i.proName,d:i.title}))},
      {title:'Watchlist',symbols:watchlist.map(i=>({s:i.proName,d:i.title}))}] })],
  heatmap: ['stock-heatmap','Indian stock heatmap', () => ({ ...shared,width:'100%',height:'100%',
    dataSource:'NIFTY50',grouping:'sector',blockSize:'market_cap_basic',blockColor:'change',
    hasTopBar:true,isDataSetEnabled:true,isZoomEnabled:true,hasSymbolTooltip:true })],
  technical: ['technical-analysis','TradingView technical analysis', ({symbol}) => ({ ...shared,width:'100%',height:'100%',
    symbol,interval:'5m',showIntervalTabs:true,displayMode:'single' })],
  screener: ['screener','Indian stock screener', () => ({ ...shared,width:'100%',height:'100%',
    market:'india',defaultColumn:'overview',defaultScreen:'most_capitalized',showToolbar:true })],
  symbol: ['symbol-info','Symbol information', ({symbol}) => ({ ...shared,width:'100%',symbol })]
};
export const widgetCsp = parentOrigin => "default-src 'none'; script-src 'self' https://s3.tradingview.com; style-src 'unsafe-inline'; " +
  "frame-src https://*.tradingview.com https://*.tradingview-widget.com; img-src https://*.tradingview.com data:; " +
  "connect-src https://*.tradingview.com https://*.tradingview-widget.com; frame-ancestors " + parentOrigin + "; base-uri 'none'";
export function widgetPage(id,query,parentOrigin = 'http://127.0.0.1:8787') {
  if (!Object.hasOwn(definitions,id)) return null;
  const symbol = symbolPattern.test(query.get('symbol')) ? query.get('symbol') : indices[0].proName;
  const watchlist = [...new Set((query.get('watchlist') ?? '').split(','))].filter(value=>symbolPattern.test(value))
    .slice(0,24).map(proName=>({proName,title:proName.split(':')[1]}));
  const [script,title,configure] = definitions[id];
  const config = JSON.stringify(configure({symbol,watchlist})).replaceAll('<','\\u003c');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
  <meta name="color-scheme" content="dark"><title>${title}</title>
  <style>
    html,body{margin:0;height:100%;overflow:hidden;background:#0b151e;color:#a7becb;font:11px system-ui}
    .tradingview-widget-container{height:100%;width:100%}.tradingview-widget-container__widget{height:calc(100% - 18px)}
    .tradingview-widget-copyright{height:18px;text-align:right;padding-right:8px}
    a{color:#76d5e5}#widget-status{position:absolute;top:10px;left:12px;z-index:1;pointer-events:none}
  </style>
  <body><div id="widget-status" role="status">Loading TradingView…</div>
  <div class="tradingview-widget-container" data-widget="${id}" data-loader="${scriptBase}${script}.js" data-parent="${parentOrigin}">
    <div class="tradingview-widget-container__widget"></div>
    <div class="tradingview-widget-copyright"><a href="https://www.tradingview.com/" rel="noopener noreferrer" target="_blank">TradingView</a></div>
  </div><script type="application/json" id="widget-config">${config}</script>
  <script src="/widget-loader.js" defer></script></body></html>`;
}
