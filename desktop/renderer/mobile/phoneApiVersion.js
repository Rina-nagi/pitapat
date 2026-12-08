import { phoneApiVersion } from '../src/phoneApiRoute.js';

export const outdatedDeviceDetail = '这台电脑上的 App 要更新以后，手机才能用它';
const speaks = health => Array.isArray(health?.apiVersions) && health.apiVersions.includes(phoneApiVersion);

export function withApiVersion(device, health) {
  const { detail, ...rest } = device, capabilities = Array.isArray(health.capabilities) ? health.capabilities : [];
  return speaks(health) ? { ...rest, state: 'ready', capabilities } : { ...rest, state: 'offline', detail: outdatedDeviceDetail, capabilities };
}

export async function speaksPhoneApi(fetcher, baseUrl) {
  const response = await fetcher(`${baseUrl}/healthz`, { cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error();
  return speaks(await response.json());
}
