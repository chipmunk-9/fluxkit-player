#!/usr/bin/env node
/**
 * Minimal WebSocket ⇄ TCP tunnel for FluxKit's RTSP and RTMP transports.
 *
 *   node examples/ws-tunnel.mjs 8889 554     # RTSP
 *   node examples/ws-tunnel.mjs 8890 1935    # RTMP
 *
 * Then:
 *   new FluxKit('#stage', {
 *     transport: { rtspGateway: 'ws://localhost:8889', rtmpGateway: 'ws://localhost:8890' },
 *   })
 *
 * This is deliberately dumb: the browser speaks the real protocol (RTSP +
 * interleaved RTP, or RTMP) through the tunnel. Put it behind auth/TLS before
 * exposing it to the internet.
 */
import { WebSocketServer } from 'ws';
import { connect } from 'node:net';

const [, , portArg = '8889', targetPortArg = '554', host = '127.0.0.1'] = process.argv;
const port = Number(portArg);
const targetPort = Number(targetPortArg);

const server = new WebSocketServer({ port });
console.log(`ws-tunnel listening on ws://0.0.0.0:${port} -> tcp ${host}:${targetPort}`);

server.on('connection', (socket) => {
  const tcp = connect(targetPort, host);
  tcp.setNoDelay(true);

  tcp.on('data', (chunk) => {
    if (socket.readyState === socket.OPEN) socket.send(chunk);
  });
  tcp.on('close', () => socket.close());
  tcp.on('error', (err) => {
    console.error('tcp error:', err.message);
    socket.close();
  });

  socket.on('message', (data) => {
    if (!tcp.destroyed) tcp.write(data);
  });
  socket.on('close', () => tcp.destroy());
  socket.on('error', () => tcp.destroy());
});
