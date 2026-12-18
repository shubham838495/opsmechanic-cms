/* Local test server: serves web/ and answers POST /exec with backend/Code.gs on the mock. */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const { createContext } = require('./gas-mock');
function start(port, seed) {
  const g = createContext({ codePath: path.join(__dirname, '../backend/Code.gs'), seed });
  const msg = g.setup();
  const adminPass = /password: (\S+)/.exec(msg)[1];
  const web = path.join(__dirname, '../web');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/exec')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(req.method === 'POST' ? g.doPost({ postData: { contents: body } }).content : g.doGet().content);
      });
      return;
    }
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(web, p);
    if (!f.startsWith(web) || !fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => srv.listen(port, () => r({ srv, g, adminPass })));
}
module.exports = { start };
