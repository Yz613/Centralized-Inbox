import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { createSmtpTransport, openSmtpSocketByHostname, type MailServerConfig } from '../mailService';

const config: MailServerConfig = {
  email: 'shadchanim@aizer.app',
  password: 'not-a-real-password',
  imapHost: 'imap.zoho.com',
  smtpHost: 'smtp.zoho.com',
  smtpPort: 465,
};

test('SMTP transport keeps the Zoho hostname for TLS verification', () => {
  const transporter = createSmtpTransport(config, { connectionTimeout: 8000 });
  const options = transporter.options as {
    host?: string;
    port?: number;
    secure?: boolean;
    getSocket?: unknown;
    tls?: { servername?: string; rejectUnauthorized?: boolean };
    connectionTimeout?: number;
  };

  assert.equal(options.host, 'smtp.zoho.com');
  assert.equal(options.port, 465);
  assert.equal(options.secure, true);
  assert.equal(typeof options.getSocket, 'function');
  assert.equal(options.tls?.servername, 'smtp.zoho.com');
  assert.equal(options.tls?.rejectUnauthorized, true);
  assert.equal(options.connectionTimeout, 8000);
});

test('implicit TLS sockets open by hostname, not a resolved IP', async (t) => {
  const seen: tls.ConnectionOptions[] = [];
  t.mock.method(tls, 'connect', ((options: tls.ConnectionOptions) => {
    seen.push(options);
    const socket = new tls.TLSSocket(new net.Socket());
    queueMicrotask(() => socket.emit('secureConnect'));
    return socket;
  }) as typeof tls.connect);

  const socketOptions = await new Promise<{ connection: net.Socket; secured?: boolean }>((resolve, reject) => {
    openSmtpSocketByHostname('smtp.zoho.com', 465, true, (err, result) => {
      if (err || !result) reject(err || new Error('missing socket'));
      else resolve(result);
    });
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, 'smtp.zoho.com');
  assert.equal(seen[0].port, 465);
  assert.equal(seen[0].servername, 'smtp.zoho.com');
  assert.equal(seen[0].rejectUnauthorized, true);
  assert.equal(net.isIP(String(seen[0].host)), 0);
  assert.equal(socketOptions.secured, true);
  socketOptions.connection.destroy();
});

test('STARTTLS sockets also open by hostname', async (t) => {
  const seen: net.NetConnectOpts[] = [];
  t.mock.method(net, 'connect', ((options: net.NetConnectOpts) => {
    seen.push(options);
    const socket = new net.Socket();
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }) as typeof net.connect);

  const socketOptions = await new Promise<{ connection: net.Socket; secured?: boolean }>((resolve, reject) => {
    openSmtpSocketByHostname('smtp.gmail.com', 587, false, (err, result) => {
      if (err || !result) reject(err || new Error('missing socket'));
      else resolve(result);
    });
  });

  assert.equal(seen.length, 1);
  assert.equal((seen[0] as net.TcpNetConnectOpts).host, 'smtp.gmail.com');
  assert.equal((seen[0] as net.TcpNetConnectOpts).port, 587);
  assert.equal(socketOptions.secured, undefined);
  socketOptions.connection.destroy();
});
