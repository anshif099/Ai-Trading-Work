const root = document.querySelector('.tradingview-widget-container');
const status = document.getElementById('widget-status');
const origin = root.dataset.parent;
let finished = false;
let frameFound = false;
function report(state) {
  if (finished && state !== 'loaded') return;
  finished = true;
  status.hidden = state === 'loaded';
  if (!status.hidden) status.textContent = 'TradingView unavailable. Check this browser’s internet access.';
  parent.postMessage({ type:'tradeguard-tradingview',widget:root.dataset.widget,state },origin);
}
const observer = new MutationObserver(() => {
  const frame = root.querySelector('iframe');
  if (!frame || frameFound) return;
  frameFound = true;
  frame.addEventListener('load',() => {
    try { if (frame.contentWindow.location.href === 'about:blank') return; }
    catch { /* A TradingView document is cross-origin. */ }
    clearTimeout(timeout);
    report('loaded');
  });
});
observer.observe(root,{childList:true,subtree:true});
const timeout = setTimeout(() => report('unavailable'),15000);
const script = document.createElement('script');
script.src = root.dataset.loader;
script.async = true;
script.textContent = document.getElementById('widget-config').textContent;
script.addEventListener('error',() => { clearTimeout(timeout);report('unavailable'); });
root.append(script);
