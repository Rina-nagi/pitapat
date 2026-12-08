module.exports = async function messageNoticeChecks({ js, touch, check, delay, scene }) {
  await js(`fixture.set({selected:'one',${scene === 'home' ? 'home' : 'messages'}:Array.from({length:30},(_,i)=>({id:'notice-'+i,text:'第 '+i+' 条原文，检查复制提示。',content:'第 '+i+' 条原文，检查复制提示。',role:'assistant',name:'样张鼠',displayName:'样张鼠',attachments:[],date:'2026-01-01T00:00:00Z',time:'2026-01-01T00:00:00Z'}))})`);
  await delay(150);
  for (const browsing of [false, true]) {
    await js(`(()=>{const n=document.querySelector('.mobile-messages,.home-messages');n.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:${browsing ? -120 : 120}}));n.scrollTop=n.scrollHeight-n.clientHeight-${browsing ? 300 : 0};n.dispatchEvent(new Event('scroll'));n.dispatchEvent(new Event('scrollend'))})()`); await delay(120);
    const before = await js('document.querySelector(".mobile-messages,.home-messages").scrollTop');
    await js(`(()=>{window.getSelection().removeAllRanges();const area=document.querySelector('.mobile-messages,.home-messages').getBoundingClientRect(),n=[...document.querySelectorAll('.message-copy-button')].find(n=>{const r=n.getBoundingClientRect();return r.top>area.top+10&&r.bottom<area.bottom-10});n.click()})()`); await delay(150);
    check('复制后提示确实占位', await js('document.querySelector(".message-copy-status")?.textContent==="已复制"'));
    const read = () => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");return {top:n.scrollTop,distance:n.scrollHeight-n.scrollTop-n.clientHeight}})()');
    const appearing = await read();
    check((browsing ? '翻阅' : '贴底') + '提示出现不拽', browsing ? Math.abs(appearing.top - before) <= 1 : appearing.distance <= 1, { before, appearing });
    await delay(2100); check('提示自动消失', await js('!document.querySelector(".message-copy-status")'));
    const disappearing = await read();
    check((browsing ? '翻阅' : '贴底') + '提示消失不拽', browsing ? Math.abs(disappearing.top - before) <= 1 : disappearing.distance <= 1, { before, disappearing });
  }
};
