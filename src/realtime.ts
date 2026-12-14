import { startPush, visible } from './push.js';
import { startDeadlines } from './deadlines.js';
import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { consumeSocket, resolveSpace } from './portfolio.js';
import { env, portfolio, tour, raw } from './db.js';
import { authorizedDigest, sessionId } from './security.js';
import { changes, participant, type Hint } from './communication.js';
import { orderId } from './orders.js';

export function attachRealtime(server: HttpServer) {
  if (!portfolio) {
    startDeadlines(server);
    startPush(server);
  }
  const io = new Server(server, {
    transports: ['websocket'],
    serveClient: false,
    maxHttpBufferSize: 2048,
    allowRequest: (req, done) => done(null, req.headers.origin === env.ORIGIN),
  });
  io.use(async (socket, next) => {
    try {
      socket.data.sid = sessionId(socket.request);
      if (portfolio && socket.handshake.auth.ticket) {
        const pass = await consumeSocket(socket.handshake.auth.ticket);
        socket.data.sid = pass.sid;
        socket.data.schema = pass.workspace;
      } else if (portfolio) {
        socket.data.schema = await resolveSpace(socket.request);
        if (!socket.data.schema) throw Error();
      }
      socket.data.actor = (await scoped(socket, () => authorizedDigest(socket.data.sid, 'customer'))).id;
      next();
    } catch {
      next(new Error('forbidden'));
    }
  });
  function scoped<T>(s: Socket, callback: () => T): T {
    return portfolio ? tour.run(s.data.schema, callback) : callback();
  }
  async function valid(socket: Socket, hint?: Hint) {
    try {
      if (
        portfolio &&
        !(
          await raw.query('SELECT 1 FROM public.portfolio_tours WHERE name=$1 AND until>now()', [
            socket.data.schema,
          ])
        ).rowCount
      )
        throw Error();
      const user = await scoped(socket, () => authorizedDigest(socket.data.sid, 'customer'));
      if (user.id !== socket.data.actor) throw Error();
      if (
        hint?.recipient === user.id &&
        hint.audience === 'driver' &&
        !hint.event.startsWith('case') &&
        !hint.event.startsWith('violation') &&
        user.driver?.status !== 'approved'
      ) {
        if (socket.data.order === hint.order) socket.disconnect(true);
        return false;
      }
      if (socket.data.order) await scoped(socket, () => participant(socket.data.sid, socket.data.order));
      return socket.connected;
    } catch {
      socket.disconnect(true);
      return false;
    }
  }
  io.on('connection', (socket) => {
    socket.join('user:' + socket.data.actor);
    socket.on('inbox:visible', async (ids: unknown) => {
      if (!portfolio && (await valid(socket))) await visible(sessionId(socket.request), ids).catch(() => {});
    });
    socket.on('unwatch', () => {
      if (socket.data.order) socket.leave('chat:' + (socket.data.schema ?? '') + socket.data.order);
      socket.data.order = undefined;
      socket.data.revision = (socket.data.revision ?? 0) + 1;
    });
    socket.on('watch', async (value: unknown, ack: unknown) => {
      if (typeof ack !== 'function') return;
      try {
        const revision = (socket.data.revision = (socket.data.revision ?? 0) + 1);
        const id = orderId.parse(value);
        if (!(await valid(socket))) throw Error();
        await scoped(socket, () => participant(socket.data.sid, id));
        if (!socket.connected || revision !== socket.data.revision) return;
        if (socket.data.order) socket.leave('chat:' + (socket.data.schema ?? '') + socket.data.order);
        socket.data.order = id;
        await socket.join('chat:' + (socket.data.schema ?? '') + id);
        ack({ ok: true });
      } catch {
        ack({ ok: false });
      }
    });
  });
  // Emit no message, preview, file, or identity. Re-authorize every recipient, including on old connections.
  async function push(h: Hint) {
    const targets = new Set(io.sockets.adapter.rooms.get('user:' + h.recipient));
    if (h.event === 'message' || h.event === 'complete')
      for (const sid of io.sockets.adapter.rooms.get('chat:' + (tour.getStore() ?? '') + h.order) ?? [])
        targets.add(sid);
    for (const sid of targets) {
      const socket = io.sockets.sockets.get(sid);
      if (!socket || !(await valid(socket, h))) continue;
      if (socket.data.actor === h.recipient) {
        if (h.event !== 'sync') socket.emit('inbox:changed');
        if (
          h.order &&
          [
            'sync',
            'offer',
            'offerChanged',
            'invitation',
            'declined',
            'replyExpired',
            'offerExpired',
            'notChosen',
            'assigned',
            'cancelled',
            'reminder',
          ].includes(h.event)
        )
          socket.emit('order:changed', { orderId: h.order });
      }
      if ((h.event === 'message' || h.event === 'complete') && socket.data.order === h.order)
        socket.emit('chat:changed', { orderId: h.order });
    }
  }
  changes.on('committed', push);
  const check = setInterval(() => {
    for (const s of io.sockets.sockets.values()) void valid(s);
  }, 15000);
  check.unref();
  server.once('close', () => {
    clearInterval(check);
    changes.off('committed', push);
  });
  return io;
}
