import useCopyText from './useCopyText.js';

export default function useOpenLink({ scope, bridge, setNotice, browse }) {
  const { copy } = useCopyText([scope]);
  return async url => {
    if (!bridge?.navigateBrowser) {
      return copy(url, { report: result => setNotice(result.ok ? '链接已复制（这台设备的窗口里不开内置浏览器）' : `${result.message}。请重试。`) });
    }
    return browse(() => bridge.navigateBrowser(url));
  };
}
