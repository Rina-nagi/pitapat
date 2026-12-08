export function mobileSourceFixture() {
  const devices = [{ id: 'home', name: 'Home', kind: 'web', state: 'ready', capabilities: [] }];
  const session = { phase: 'connected', revision: 1 };
  return { devices: () => devices, offers: () => [], subscribe: () => () => {}, retry() {}, start() {}, pair() {}, session: () => session };
}
