import type { Server } from 'node:http';
import { Duplex } from 'node:stream';

// Socket-restricted sandboxes can still exercise Node's HTTP client and parser.
export function connectOverStreams(server: Server): Duplex {
  function socketTo(peer: () => Duplex) {
    return new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        peer().push(chunk);
        done();
      },
      final(done) {
        peer().push(null);
        done();
      },
    });
  }
  const inbound: Duplex = socketTo(() => outbound);
  const outbound: Duplex = socketTo(() => inbound);
  server.emit('connection', inbound);
  return outbound;
}
