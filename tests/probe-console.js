'use strict';
const wsUrl = process.argv[2];
const ws = new WebSocket(wsUrl);
let id = 0;
ws.onopen = () => {
  ws.send(JSON.stringify({ id: ++id, method: 'Runtime.enable' }));
  ws.send(JSON.stringify({ id: ++id, method: 'Page.enable' }));
  ws.send(JSON.stringify({ id: ++id, method: 'Page.reload', params: { ignoreCache: true } }));
  setTimeout(() => { ws.close(); process.exit(0); }, 4000);
};
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    console.log('EXCEPTION:', d.text, d.exception && d.exception.description, d.url, d.lineNumber);
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    console.log('CONSOLE ERROR:', m.params.args.map(a => a.value || a.description).join(' '));
  }
};
