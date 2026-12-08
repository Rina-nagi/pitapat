// 几台设备各自按自己的顺序（新的在前）回命中，这里只比每台队头那条的时刻，⛔ 给一台内部重排：
// 下一页的 before 认的是那台自己的顺序。时刻按解析出来的时刻比，库里 ts 是文本、新旧格式混着，⛔ 按文本比。

const moment = hit => {
  const parsed = Date.parse(hit.ts);
  return Number.isFinite(parsed) ? parsed : -Infinity;
};

export const searchable = device => device.status === 'ok';

export function mergeHits(devices, { only = null, limit }) {
  const lanes = devices.filter(device => searchable(device) && (only === null || device.deviceId === only))
    .map(device => ({ device, at: 0 }));
  const hits = [];
  while (hits.length < limit) {
    if (lanes.some(lane => lane.at >= lane.device.hits.length && lane.device.more)) break;
    let pick = null;
    for (const lane of lanes) {
      if (lane.at >= lane.device.hits.length) continue;
      if (!pick || moment(lane.device.hits[lane.at]) > moment(pick.device.hits[pick.at])) pick = lane;
    }
    if (!pick) break;
    hits.push({ ...pick.device.hits[pick.at], deviceId: pick.device.deviceId });
    pick.at += 1;
  }
  const waiting = lanes.filter(lane => lane.at >= lane.device.hits.length && lane.device.more).map(lane => lane.device.deviceId);
  const end = !waiting.length && lanes.every(lane => lane.at >= lane.device.hits.length);
  return { hits, waiting: hits.length < limit ? waiting : [], end };
}

export function mergedTotal(devices, only = null) {
  const selected = devices.filter(device => searchable(device) && (only === null || device.deviceId === only));
  return selected.some(device => device.total === null) ? null : selected.reduce((sum, device) => sum + device.total, 0);
}
