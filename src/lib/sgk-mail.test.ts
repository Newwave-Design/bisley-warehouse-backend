import assert from 'node:assert/strict';
import test from 'node:test';
import { SgkMailError, batchFileName, emailCsvToSgk, joinBatchCsvs, longDay, mailText, sgkRecipient } from './sgk-mail.js';

const HEADER = 'Order_No,Del_Name';

test('the first list of a day has no number, later lists do', () => {
  assert.equal(batchFileName('2026-11-30', 1), 'SGK-orders-2026-11-30.csv');
  assert.equal(batchFileName('2026-11-30', 2), 'SGK-orders-2026-11-30-2.csv');
  assert.equal(batchFileName('2026-11-30', null), 'SGK-orders-2026-11-30.csv');
});

test('a day is its lists joined under one header', () => {
  const first = `﻿${HEADER}\r\nA1,Ann\r\nA2,Ann\r\n`;
  const second = `﻿${HEADER}\r\nB1,Bob\r\n`;
  assert.equal(joinBatchCsvs([first, second]), `﻿${HEADER}\r\nA1,Ann\r\nA2,Ann\r\nB1,Bob\r\n`);
  assert.equal(joinBatchCsvs([first]), first);
  assert.equal(joinBatchCsvs([]), '');
});

test('the day is written out in full', () => {
  assert.equal(longDay('2026-11-30'), 'Monday 30 November 2026');
});

test('the email says whether it adds to the day or is a resend', () => {
  assert.match(mailText({ date: '2026-11-30', orders: 1, kind: 'first' }), /^Bisley orders for delivery, Monday 30 November 2026\./);
  assert.match(mailText({ date: '2026-11-30', orders: 3, kind: 'more' }), /added to Monday 30 November 2026/);
  assert.match(mailText({ date: '2026-11-30', orders: 3, kind: 'day' }), /full list .* sent again/);
  assert.match(mailText({ date: '2026-11-30', orders: 1, kind: 'batch' }), /1 order is on the attached CSV/);
});

test('staging never emails SGK unless a test address is set', () => {
  const was = { env: process.env.WAREHOUSE_ENV, to: process.env.SGK_EMAIL_TO };
  try {
    delete process.env.SGK_EMAIL_TO;
    process.env.WAREHOUSE_ENV = 'staging';
    assert.throws(() => sgkRecipient(), SgkMailError);
    process.env.SGK_EMAIL_TO = 'test@example.org';
    assert.equal(sgkRecipient(), 'test@example.org');
    delete process.env.SGK_EMAIL_TO;
    delete process.env.WAREHOUSE_ENV;
    assert.equal(sgkRecipient(), 'collections@sgkdistribution.co.uk');
  } finally {
    if (was.env === undefined) delete process.env.WAREHOUSE_ENV; else process.env.WAREHOUSE_ENV = was.env;
    if (was.to === undefined) delete process.env.SGK_EMAIL_TO; else process.env.SGK_EMAIL_TO = was.to;
  }
});

test('the CSV goes to Resend as a base64 attachment and a refusal is reported', async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.RESEND_API_KEY, from: process.env.SGK_EMAIL_FROM, to: process.env.SGK_EMAIL_TO, env: process.env.WAREHOUSE_ENV };
  try {
    process.env.RESEND_API_KEY = 're_test';
    process.env.SGK_EMAIL_FROM = 'Bisley Shop <orders@example.org>';
    delete process.env.SGK_EMAIL_TO;
    delete process.env.WAREHOUSE_ENV;
    let seen: { url: string; body: any; auth: string } | null = null;
    globalThis.fetch = (async (url: string, init: any) => {
      seen = { url, body: JSON.parse(init.body), auth: init.headers.Authorization };
      return new Response(JSON.stringify({ id: 'msg_1' }), { status: 200 });
    }) as typeof fetch;
    const result = await emailCsvToSgk({ subject: 'S', text: 'T', filename: 'SGK-orders-2026-11-30.csv', csv: `${HEADER}\r\n` });
    assert.deepEqual(result, { to: 'collections@sgkdistribution.co.uk', id: 'msg_1' });
    assert.equal(seen!.url, 'https://api.resend.com/emails');
    assert.equal(seen!.auth, 'Bearer re_test');
    assert.deepEqual(seen!.body.to, ['collections@sgkdistribution.co.uk']);
    assert.equal(seen!.body.attachments[0].filename, 'SGK-orders-2026-11-30.csv');
    assert.equal(Buffer.from(seen!.body.attachments[0].content, 'base64').toString('utf8'), `${HEADER}\r\n`);

    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'The domain is not verified' }), { status: 403 })) as typeof fetch;
    await assert.rejects(() => emailCsvToSgk({ subject: 'S', text: 'T', filename: 'f.csv', csv: HEADER }), /domain is not verified/);

    delete process.env.RESEND_API_KEY;
    await assert.rejects(() => emailCsvToSgk({ subject: 'S', text: 'T', filename: 'f.csv', csv: HEADER }), /RESEND_API_KEY/);
  } finally {
    globalThis.fetch = keep.fetch;
    for (const [name, value] of [['RESEND_API_KEY', keep.key], ['SGK_EMAIL_FROM', keep.from], ['SGK_EMAIL_TO', keep.to], ['WAREHOUSE_ENV', keep.env]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
