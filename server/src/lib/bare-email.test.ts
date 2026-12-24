import { describe, it, expect } from 'vitest';
import { domainToASCII } from 'url';
import nodemailer from 'nodemailer';
import { isBareEmail } from './bare-email.js';

// The real mail library, building messages in memory: nothing is sent.
const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
const recipients = async (to: string): Promise<string[]> =>
  ((await transport.sendMail({ from: 'alerts@sender.example', to, text: 'x' })) as { envelope: { to: string[] } }).envelope.to;

it.each(['dana@household.example', "o'dana_1.x@mail.household.example", 'dana+prices@household.example', 'dana@HOUSEHOLD.example',
  'dána@household.example', 'dana@bücher.example', 'dana..x@household.example'])('%s is one', a => {
  expect(isBareEmail(a)).toBe(true);
});

it.each(['', 'dana', 'dana@household', '@household.example', '.dana@household.example', 'dana @household.example',
  'dana@household.example\n', 'da\u0000na@household.example', 'da\u200bna@household.example', 'dana@house\u00adhold.example',
  'dana@house\ufe0fhold.example', 'da\u034fna@household.example', 'dana@other.example/household.example', 'dana@127.1', 'dana@1.0x7f',
  `${'a'.repeat(250)}@household.example`])('%j is not', a => {
  expect(isBareEmail(a)).toBe(false);
});

describe('the mail library sends to exactly the address that passed', () => {
  // Every character up to U+02FF in every place, and the look-alikes of dots, brackets and @.
  const chars = [...Array.from({ length: 0x2ff }, (_, i) => i + 1), 0x2024, 0x3002, 0xff0e, 0xff61, 0x200b, 0x200d, 0x202e, 0xfeff, 0xfe0f, 0x34f, 0x3164, 0xff20, 0xff1c, 0xff0c]
    .map(c => String.fromCodePoint(c));
  const places: [string, (c: string) => string][] = [
    ['first', c => `${c}dana@shop.example`], ['inside the name', c => `da${c}na@shop.example`], ['twice', c => `da${c}${c}na@shop.example`],
    ['before the @', c => `dana${c}@shop.example`], ['after the @', c => `dana@${c}shop.example`], ['inside the domain', c => `dana@sh${c}op.example`],
    ['before the last dot', c => `dana@shop${c}.example`], ['last', c => `dana@shop.example${c}`],
  ];

  it.each(places)('a character %s', async (_where, make) => {
    const changed: string[] = [];
    let passed = 0;
    for (const address of chars.map(make).filter(isBareEmail)) {
      passed++;
      const at = address.lastIndexOf('@');
      const name = address.slice(0, at);
      const domain = address.slice(at + 1);
      const got = await recipients(address);
      const [to] = got;
      const cut = to?.lastIndexOf('@') ?? -1;
      // Quotes around the name mean the same mailbox (a name with two dots together needs them).
      const sameName = [name, `"${name}"`].includes(to?.slice(0, cut) ?? '');
      const gotDomain = to?.slice(cut + 1) ?? '';
      // An ordinary domain letter for letter; one with other letters by its encoded form.
      const sameDomain = /^[\x21-\x7e]+$/.test(domain)
        ? gotDomain === domain.toLowerCase()
        : gotDomain !== '' && domainToASCII(gotDomain) === domainToASCII(domain);
      if (got.length !== 1 || !sameName || !sameDomain) changed.push(`${JSON.stringify(address)} -> ${JSON.stringify(got)}`);
    }
    expect(passed).toBeGreaterThan(300);
    expect(changed).toEqual([]);
  });
});
