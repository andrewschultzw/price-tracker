import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import net from 'net';

// The real mail library, sending to a small mail server on this machine.
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { config } from '../config.js';
import { logger } from '../logger.js';
import { resetEmailTransportForTesting, sendEmail, sendEmailDigest, testEmail } from './email.js';

let commands: string[];
let message: string;
let refused: string | null;
let server: net.Server;

beforeEach(async () => {
  vi.clearAllMocks();
  commands = [];
  message = '';
  refused = null;
  server = net.createServer(socket => {
    let buffer = '';
    let inData = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on('error', () => undefined);
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const part = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          message = part;
          inData = false;
          say('250 queued');
          continue;
        }
        commands.push(part);
        if (part.startsWith('EHLO')) { say('250-localhost'); say('250 AUTH PLAIN'); }
        else if (part.startsWith('AUTH')) say('235 ok');
        else if (part.startsWith('RCPT') && refused && part.includes(refused)) say(`550 5.1.1 no such user <${refused}>`);
        else if (part === 'DATA') { inData = true; say('354 go on'); }
        else say('250 ok');
      }
    });
    say('220 localhost ready');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  Object.assign(config, {
    smtpHost: '127.0.0.1', smtpPort: (server.address() as net.AddressInfo).port,
    smtpUser: 'alerts@sender.example', smtpPass: 'made-up', smtpFrom: 'Price Tracker <alerts@sender.example>',
  });
  resetEmailTransportForTesting();
});
afterEach(async () => {
  resetEmailTransportForTesting();
  await new Promise(resolve => server.close(resolve));
});

describe('a real send', () => {
  it('signs in, and hands over both versions with our own message id', async () => {
    await sendEmail('dana@household.example', {
      subject: 'Price drop: Café grinder is €19.99', text: 'Buy now: https://shop.example/1', html: '<p>Buy now</p>',
    }, '<batch-1@sender.example>');
    expect(commands[1]).toBe(`AUTH PLAIN ${Buffer.from('\0alerts@sender.example\0made-up').toString('base64')}`);
    expect(commands.slice(2)).toEqual(['MAIL FROM:<alerts@sender.example>', 'RCPT TO:<dana@household.example>', 'DATA']);
    expect(message).toMatch(/^From: Price Tracker <alerts@sender\.example>\r$/m);
    expect(message).toMatch(/^To: dana@household\.example\r$/m);
    expect(message).toMatch(/^Message-ID: <batch-1@sender\.example>\r$/m);
    expect(message).toMatch(/^Subject: =\?UTF-8\?/m);
    expect(message).toContain('multipart/alternative');
    expect(message).toContain('Buy now: https://shop.example/1');
    expect(message).toContain('<p>Buy now</p>');
  });

  it('a mail server that is not there: the log says why', async () => {
    const free = net.createServer();
    await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
    config.smtpPort = (free.address() as net.AddressInfo).port;
    await new Promise(resolve => free.close(resolve));
    expect(await sendEmailDigest('dana@household.example', 's', 't', '<p>h</p>')).toBe(false);
    expect(vi.mocked(logger.error).mock.calls[0][0]).toMatchObject({ err: { code: 'ESOCKET', originalCode: 'ECONNREFUSED', command: 'CONN' } });
  });

  it('an address the mail server turns down: said to the user, and only codes in the log', async () => {
    refused = 'dana@household.example';
    expect(await testEmail(refused)).toEqual({
      ok: false, error: 'The test email could not be sent to that address. Check it and try again.',
    });
    expect(await sendEmailDigest(refused, 's', 't', '<p>h</p>')).toBe(false);
    const calls = vi.mocked(logger.error).mock.calls;
    expect(calls[0][0]).toMatchObject({ code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' });
    expect(calls[1][0]).toMatchObject({ err: { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' } });
    expect(JSON.stringify(calls)).not.toContain('household');
  });
});
