import '../src/theme.css';

const SEEN = 'pitapat.mobile.splash-seen';
const SPLASH_BUDGET = 1200;

function claimSplash(browser) {
  if (browser.document.hidden) return false;
  if (browser.navigator.standalone !== true && !browser.matchMedia('(display-mode: standalone)').matches) return false;
  try {
    if (browser.sessionStorage.getItem(SEEN) !== null) return false;
    browser.sessionStorage.setItem(SEEN, '1');
    return true;
  } catch {
    return false;
  }
}

function loadAsset(browser, element, signal) {
  return new Promise(resolve => {
    const settle = loaded => {
      element.removeEventListener('load', onload);
      element.removeEventListener('error', onerror);
      signal.removeEventListener('abort', onerror);
      resolve(loaded);
    };
    const onload = () => settle(true);
    const onerror = () => settle(false);
    element.addEventListener('load', onload);
    element.addEventListener('error', onerror);
    signal.addEventListener('abort', onerror);
    browser.document.head.append(element);
  });
}

async function showSplash(browser, requestApp) {
  const { document } = browser;
  const { splashScript, splashStyle } = document.getElementById('root').dataset;
  const script = document.createElement('script');
  script.src = splashScript;
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.media = 'not all';
  style.href = splashStyle;
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = browser.setTimeout(() => controller.abort(), SPLASH_BUDGET);
  const [loadedScript, loadedStyle] = await Promise.all([loadAsset(browser, script, signal), loadAsset(browser, style, signal)])
    .finally(() => {
      browser.clearTimeout(deadline);
      script.remove();
    });
  if (signal.aborted || !loadedScript || !loadedStyle || !script.startMobileSplash) {
    style.remove();
    return false;
  }
  style.media = 'all';
  script.startMobileSplash(requestApp);
  return true;
}

async function loadApp(browser) {
  const requestApp = () => import('./main.jsx');
  if (claimSplash(browser) && await showSplash(browser, requestApp)) return;
  await requestApp();
}

void loadApp(window);
