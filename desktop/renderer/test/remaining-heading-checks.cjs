module.exports = async function measureRemainingHeadings({ js, wait, report }) {
  const measure = selector => js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n)throw Error('Missing real heading');const s=getComputedStyle(n);return{text:n.textContent,font:s.fontSize,color:s.color,fontFamily:s.fontFamily}})()`);
  report.headingRoles = { private: await measure('.conversation-header .conversation-name') };
  await js(`[...document.querySelectorAll('.tabs button')].find(n=>n.textContent==='group').click()`);
  await wait(`!![...document.querySelectorAll('.sidebar button.session')].find(n=>n.textContent.includes('工单群'))`);
  await js(`[...document.querySelectorAll('.sidebar button.session')].find(n=>n.textContent.includes('工单群')).click()`);
  await wait('!!document.querySelector(".conversation-header .group-title")');
  report.headingRoles.group = await measure('.conversation-header .group-title');
};
