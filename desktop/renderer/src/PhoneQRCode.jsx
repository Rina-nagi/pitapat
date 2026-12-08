import React, { useMemo } from 'react';
import qrcode from 'qrcode-generator';
import { ErrorState } from './StatusMessage.jsx';

export function phoneQrShape(value) {
  const qr = qrcode(0, 'M');
  qr.addData(value, 'Byte'); qr.make();
  const count = qr.getModuleCount(), cells = [];
  for (let row = 0; row < count; row++) for (let col = 0; col < count; col++) {
    if (qr.isDark(row, col)) cells.push(`M${col + 4} ${row + 4}h1v1h-1z`);
  }
  return { size: count + 8, path: cells.join('') };
}

export default function PhoneQRCode({ value }) {
  const shape = useMemo(() => { try { return phoneQrShape(value); } catch { return null; } }, [value]);
  if (!shape) return <ErrorState>二维码没能画出来，可以复制旁边的链接。</ErrorState>;
  return <svg className="phone-qr" role="img" aria-label="手机配对二维码" width="256" height="256" viewBox={`0 0 ${shape.size} ${shape.size}`} shapeRendering="crispEdges"><rect width={shape.size} height={shape.size} fill="#fff" /><path d={shape.path} fill="#000" /></svg>;
}
