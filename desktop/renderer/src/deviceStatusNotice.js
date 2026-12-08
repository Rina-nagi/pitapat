const CHANNEL_DOWN = {
  window: '窗口连接断开了，正在重新连接。',
  group: '设备连接断开了，正在重新连接。',
};

export function createNoticeWriter(write) {
  let owner = null;
  const show = (writer, value) => { owner = writer; write(value); };
  const withdraw = writer => { if (owner === writer) show(null, ''); };
  return {
    setNotice: value => show(null, value),
    showDeviceStatus: detail => { if (detail) show('device', detail); else withdraw('device'); },
    showChannelState: (channel, connected, detail) => {
      if (connected) withdraw(channel); else if (detail) show(channel, CHANNEL_DOWN[channel]);
    },
  };
}
