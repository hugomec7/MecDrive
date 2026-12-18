// Ferramenta de teste: conversa com a janela do app pela porta de depuração do WebView2.
// Uso: node cdp.js <porta> eval "<js>"   |   node cdp.js <porta> shot <arquivo.png>
let [, , port, cmd, arg] = process.argv;
(async () => {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
  const send = (method, params = {}) => new Promise((r) => { pend.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  if (cmd === 'evalfile') { cmd = 'eval'; arg = require('fs').readFileSync(arg, 'utf8'); }
  if (cmd === 'eval') {
    const r = await send('Runtime.evaluate', { expression: arg, awaitPromise: true, returnByValue: true });
    const res = r.result.exceptionDetails ? { erro: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text } : r.result.result.value;
    console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 1));
  } else if (cmd === 'drag') {
    // node cdp.js <porta> drag x1,y1 x2,y2 [ctrl|shift]: aperta, move em passos e solta, como um mouse de verdade
    const [a, b, mod] = process.argv.slice(4);
    const [x1, y1] = a.split(',').map(Number), [x2, y2] = b.split(',').map(Number);
    const modifiers = mod === 'ctrl' ? 2 : mod === 'shift' ? 8 : 0;
    const m = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', modifiers, ...extra });
    await m('mouseMoved', x1, y1, { button: 'none' });
    await m('mousePressed', x1, y1, { clickCount: 1, buttons: 1 });
    for (let i = 1; i <= 12; i++) { await m('mouseMoved', x1 + ((x2 - x1) * i) / 12, y1 + ((y2 - y1) * i) / 12, { buttons: 1 }); await new Promise((r) => setTimeout(r, 16)); }
    await m('mouseReleased', x2, y2, { clickCount: 1 });
    console.log('arrastou');
  } else if (cmd === 'click') {
    const [a, mod] = process.argv.slice(4);
    const [x, y] = a.split(',').map(Number);
    const modifiers = mod === 'ctrl' ? 2 : mod === 'shift' ? 8 : 0;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, modifiers, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, modifiers });
    console.log('clicou');
  } else if (cmd === 'key') {
    // node cdp.js <porta> key z ctrl
    const [k, mod] = process.argv.slice(4);
    const modifiers = mod === 'ctrl' ? 2 : mod === 'shift' ? 8 : 0;
    const code = 'Key' + k.toUpperCase();
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, modifiers, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, modifiers, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) });
    console.log('tecla');
  } else if (cmd === 'shot') {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    require('fs').writeFileSync(arg, Buffer.from(r.result.data, 'base64'));
    console.log('print salvo em', arg);
  }
  ws.close();
})().catch((e) => { console.error('falhou:', e.message || e); process.exit(1); });
