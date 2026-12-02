import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';

const secret = process.env.COUNCIL_PROXY_SECRET;
if (!secret || !/^[a-f0-9]{64}$/.test(secret)) process.exit(1);
const expected = Buffer.from('Basic ' + Buffer.from('council:' + secret).toString('base64'));
const server = createServer({ headersTimeout: 10000 }, (request, response) => {
  response.writeHead(405, { Allow: 'CONNECT', Connection: 'close' }).end();
});
server.on('connect', (request, client, head) => {
  client.on('error', () => client.destroy());
  const actual = Buffer.from(request.headers['proxy-authorization'] ?? '');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Council"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const target = /^(\[[\da-f:]+\]|[a-z\d.-]+):(\d{1,5})$/i.exec(request.url ?? '');
  const port = Number(target?.[2]);
  if (!target || port < 1 || port > 65535) {
    client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const upstream = connect({ host: target[1].replace(/^\[|\]$/g, ''), port });
  upstream.setTimeout(10000, () => upstream.destroy(new Error('Connection timed out')));
  upstream.once('connect', () => {
    upstream.setTimeout(0);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  upstream.on('error', () => {
    if (client.bytesWritten) client.destroy();
    else client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  client.once('close', () => upstream.destroy());
});
process.stdin.resume();
process.stdin.once('end', () => process.exit(0));
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`));
