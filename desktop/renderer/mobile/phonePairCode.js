export function phonePairCode(input, origin) {
  let code = input.trim();
  if (/^[a-z][a-z\d+.-]*:/i.test(code)) {
    const url = new URL(code);
    if (url.origin !== origin || url.pathname !== '/m/' || url.username || url.password) throw new Error();
    code = new URLSearchParams(url.hash.slice(1)).get('pair');
  }
  if (!code) throw new Error();
  return code;
}
