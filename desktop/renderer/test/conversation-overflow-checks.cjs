const assert = require('node:assert/strict');

module.exports = async function ({ js, wait, click }) {
  const measure = () => js(`(()=>{const content=document.querySelector('.conversation-content'),flow=document.querySelector('.flow-event.is-standalone .flow-text'),table=document.querySelector('.message-markdown table');return{contentFits:content.scrollWidth<=content.clientWidth,flowFits:flow.scrollWidth<=flow.clientWidth,flowWraps:flow.getBoundingClientRect().height>parseFloat(getComputedStyle(flow).lineHeight),tableScrolls:table.scrollWidth>table.clientWidth,columns:table.querySelectorAll('th').length}})()`);
  const initial = await measure();
  assert.deepEqual(initial, { contentFits: true, flowFits: true, flowWraps: true, tableScrolls: true, columns: 24 });
  const before = await js('getComputedStyle(document.querySelector(".composer")).borderColor');
  await click('.composer-textarea');
  assert.equal(await js('getComputedStyle(document.querySelector(".composer")).borderColor'), before);
  await js(`(async()=>{const files=new DataTransfer();for(const [width,height]of [[600,1600],[1600,600],[800,1000]]){const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;const context=canvas.getContext('2d');context.fillStyle='#d9cad4';context.fillRect(0,0,width,height);const blob=await new Promise(resolve=>canvas.toBlob(resolve));files.items.add(new File([blob],width+'x'+height+'.png',{type:'image/png'}))}const input=document.querySelector('input[type=file][aria-label="选择图片或文件"]');input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await wait('document.querySelectorAll(".desktop-private-attachments .attachment-image img").length===3 && [...document.querySelectorAll(".desktop-private-attachments .attachment-image img")].every(n=>n.complete && n.naturalHeight)');
  const attachments = await js(`(()=>{const list=document.querySelector('.desktop-private-attachments>.attachment-list');return{verticalFits:list.scrollHeight<=list.clientHeight,imagesFit:[...list.querySelectorAll('.attachment-image img')].every(n=>{const a=n.getBoundingClientRect(),b=n.parentElement.getBoundingClientRect();return a.left>=b.left&&a.right<=b.right&&a.top>=b.top&&a.bottom<=b.bottom}),removeHits:[...list.querySelectorAll('.remove-attachment')].every(n=>{const r=n.getBoundingClientRect();return n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})}})()`);
  assert.deepEqual(attachments, { verticalFits: true, imagesFit: true, removeHits: true });
  assert.deepEqual(await measure(), initial);
  await js('document.querySelector(".conversation-content").scrollTop=0');
  return { ...initial, ...attachments, focusUnchanged: true };
};
