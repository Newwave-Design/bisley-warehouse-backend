import assert from 'node:assert/strict';
import test from 'node:test';
import { SgkMailError, batchFileName, collectionSubject, collectionText, collectionsRecipient, csvWeight, pickCurrentCollection, emailCollectionRequest, emailCsvToSgk, joinBatchCsvs, longDay, mailText, nextWorkingDay, sgkRecipient } from './sgk-mail.js';

const HEADER = 'Order_No,Del_Name,Item_Qty,Item_Wgt';

test('the first list of a day has no number, later lists do', () => {
  assert.equal(batchFileName('2026-11-30', 1), 'SGK-orders-2026-11-30.csv');
  assert.equal(batchFileName('2026-11-30', 2), 'SGK-orders-2026-11-30-2.csv');
  assert.equal(batchFileName('2026-11-30', null), 'SGK-orders-2026-11-30.csv');
});

test('a day is its lists joined under one header', () => {
  const first = `﻿${HEADER}\r\nA1,Ann,1,10\r\nA2,Ann,1,5\r\n`;
  const second = `﻿${HEADER}\r\nB1,Bob,2,20\r\n`;
  assert.equal(joinBatchCsvs([first, second]), `﻿${HEADER}\r\nA1,Ann,1,10\r\nA2,Ann,1,5\r\nB1,Bob,2,20\r\n`);
  assert.equal(joinBatchCsvs([first]), first);
  assert.equal(joinBatchCsvs([]), '');
});

test('the day is written out in full', () => {
  assert.equal(longDay('2026-11-30'), 'Monday 30 November 2026');
});

test('collection is the next working day, so Friday goes to Monday', () => {
  assert.equal(nextWorkingDay('2026-11-30'), '2026-12-01');
  assert.equal(nextWorkingDay('2026-12-03'), '2026-12-04');
  assert.equal(nextWorkingDay('2026-12-04'), '2026-12-07');
  assert.equal(nextWorkingDay('2026-12-05'), '2026-12-07');
});

test('the weight is the Item_Wgt column added up, and lines without one are counted', () => {
  assert.deepEqual(csvWeight(`﻿${HEADER}\r\nA1,"Smith, Ann",1,10.5\r\nA2,Ann,2,24.3\r\nA3,Bob,1,\r\n`), { kg: 34.8, unweighed: 1 });
  assert.deepEqual(csvWeight('Order_No\r\nA1\r\n'), { kg: 0, unweighed: 0 });
  assert.deepEqual(csvWeight(''), { kg: 0, unweighed: 0 });
});

test('the order email says whether it adds to the day or is a resend', () => {
  assert.match(mailText({ date: '2026-11-30', orders: 1, kind: 'first' }), /^Bisley orders for delivery, Monday 30 November 2026\./);
  assert.match(mailText({ date: '2026-11-30', orders: 3, kind: 'more' }), /added to Monday 30 November 2026/);
  assert.match(mailText({ date: '2026-11-30', orders: 3, kind: 'day' }), /full list .* sent again/);
  assert.match(mailText({ date: '2026-11-30', orders: 1, kind: 'batch' }), /1 order is on the attached CSV/);
});

test('the collection request has the address, contact, orders, date and time, weight and the tail lift', () => {
  const text = collectionText({ date: '2026-11-30', orders: 9, kg: 312.4, unweighed: 0, collectionOn: '2026-12-01', kind: 'new' });
  for (const line of [
    'OVARA PRODUCTS LIMITED', 'Unit B7A, Brecon House', 'Mamhilad Park Estate', 'Pontypool', 'NP4 0HZ',
    'Contact: Ovara Products, 01873 900095, orders@bisleydirect.co.uk',
    'Total orders to be collected: 9',
    'Preferred collection: Tuesday 1 December 2026 at 4:00pm',
    'Total weight of the goods: 312.4 kg',
    'Vehicle requirements: Tail lift required',
  ]) assert.ok(text.includes(line), line);
  assert.equal(collectionSubject({ date: '2026-11-30', orders: 1, kg: 5, unweighed: 0, collectionOn: '2026-12-01', kind: 'new' }), 'Collection request: 1 order, Tuesday 1 December 2026 4:00pm');
  assert.match(collectionSubject({ date: '2026-11-30', orders: 2, kg: 5, unweighed: 0, collectionOn: '2026-12-01', kind: 'more' }), /^Additional collection: 2 orders/);
  assert.match(collectionText({ date: '2026-11-30', orders: 2, kg: 5, unweighed: 2, collectionOn: '2026-12-01', kind: 'more' }), /2 lines have no weight on the list/);
});

test('staging never emails SGK unless test addresses are set', () => {
  const was = { env: process.env.WAREHOUSE_ENV, to: process.env.SGK_EMAIL_TO, col: process.env.SGK_COLLECTIONS_EMAIL_TO };
  try {
    delete process.env.SGK_EMAIL_TO;
    delete process.env.SGK_COLLECTIONS_EMAIL_TO;
    process.env.WAREHOUSE_ENV = 'staging';
    assert.throws(() => sgkRecipient(), SgkMailError);
    assert.throws(() => collectionsRecipient(), SgkMailError);
    process.env.SGK_EMAIL_TO = 'test@example.org';
    process.env.SGK_COLLECTIONS_EMAIL_TO = 'test2@example.org';
    assert.equal(sgkRecipient(), 'test@example.org');
    assert.equal(collectionsRecipient(), 'test2@example.org');
    delete process.env.SGK_EMAIL_TO;
    delete process.env.SGK_COLLECTIONS_EMAIL_TO;
    delete process.env.WAREHOUSE_ENV;
    assert.equal(sgkRecipient(), 'operations@sgkdistribution.co.uk');
    assert.equal(collectionsRecipient(), 'collections@sgkdistribution.co.uk');
  } finally {
    for (const [name, value] of [['WAREHOUSE_ENV', was.env], ['SGK_EMAIL_TO', was.to], ['SGK_COLLECTIONS_EMAIL_TO', was.col]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('the CSV goes to operations and the request to collections, and a refusal is reported', async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.RESEND_API_KEY, from: process.env.SGK_EMAIL_FROM, to: process.env.SGK_EMAIL_TO, col: process.env.SGK_COLLECTIONS_EMAIL_TO, env: process.env.WAREHOUSE_ENV, cc: process.env.SGK_EMAIL_CC };
  try {
    process.env.RESEND_API_KEY = 're_test';
    process.env.SGK_EMAIL_FROM = 'Bisley Shop <orders@example.org>';
    process.env.SGK_EMAIL_CC = 'copy@example.org';
    delete process.env.SGK_EMAIL_TO;
    delete process.env.SGK_COLLECTIONS_EMAIL_TO;
    delete process.env.WAREHOUSE_ENV;
    const seen: { url: string; body: any; auth: string }[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      seen.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      return new Response(JSON.stringify({ id: `msg_${seen.length}` }), { status: 200 });
    }) as typeof fetch;

    const csvResult = await emailCsvToSgk({ subject: 'S', text: 'T', filename: 'SGK-orders-2026-11-30.csv', csv: `${HEADER}\r\n` });
    assert.deepEqual(csvResult, { to: 'operations@sgkdistribution.co.uk', id: 'msg_1' });
    assert.equal(seen[0].url, 'https://api.resend.com/emails');
    assert.equal(seen[0].auth, 'Bearer re_test');
    assert.deepEqual(seen[0].body.to, ['operations@sgkdistribution.co.uk']);
    assert.deepEqual(seen[0].body.cc, ['copy@example.org']);
    assert.equal(seen[0].body.attachments[0].filename, 'SGK-orders-2026-11-30.csv');
    assert.equal(Buffer.from(seen[0].body.attachments[0].content, 'base64').toString('utf8'), `${HEADER}\r\n`);

    const request = await emailCollectionRequest({ date: '2026-11-30', orders: 3, kg: 40, unweighed: 0, collectionOn: '2026-12-01', kind: 'new' });
    assert.deepEqual(request, { to: 'collections@sgkdistribution.co.uk', id: 'msg_2' });
    assert.deepEqual(seen[1].body.to, ['collections@sgkdistribution.co.uk']);
    assert.deepEqual(seen[1].body.cc, ['copy@example.org']);
    assert.equal(seen[1].body.attachments, undefined);
    assert.match(seen[1].body.text, /Vehicle requirements: Tail lift required/);

    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'The domain is not verified' }), { status: 403 })) as typeof fetch;
    await assert.rejects(() => emailCsvToSgk({ subject: 'S', text: 'T', filename: 'f.csv', csv: HEADER }), /domain is not verified/);

    delete process.env.RESEND_API_KEY;
    await assert.rejects(() => emailCsvToSgk({ subject: 'S', text: 'T', filename: 'f.csv', csv: HEADER }), /RESEND_API_KEY/);
  } finally {
    globalThis.fetch = keep.fetch;
    for (const [name, value] of [['RESEND_API_KEY', keep.key], ['SGK_EMAIL_FROM', keep.from], ['SGK_EMAIL_TO', keep.to], ['SGK_COLLECTIONS_EMAIL_TO', keep.col], ['WAREHOUSE_ENV', keep.env], ['SGK_EMAIL_CC', keep.cc]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('the current collection is the earliest one still to come; today counts until 4pm', () => {
  const days = ['2026-12-03', '2026-12-04', '2026-12-05']
  assert.equal(pickCurrentCollection(days, { date: '2026-12-04', hour: 15 }), '2026-12-04')
  assert.equal(pickCurrentCollection(days, { date: '2026-12-04', hour: 16 }), '2026-12-05')
  assert.equal(pickCurrentCollection(['2026-12-03', ''], { date: '2026-12-04', hour: 9 }), null)
})

test('adding to a booked collection names the collection and the order numbers', () => {
  const request = { date: '2026-12-05', orders: 1, kg: 42, unweighed: 0, collectionOn: '2026-12-05', kind: 'more' as const, orderNumbers: ['000416OV'] }
  const text = collectionText(request)
  assert.match(text, /^Please add these Bisley orders to the collection already booked for Saturday 5 December 2026 at 4:00pm\./)
  assert.match(text, /Order numbers: 000416OV/)
  assert.doesNotMatch(text, /£/)
  assert.equal(collectionSubject(request), 'Additional collection: 1 order, Saturday 5 December 2026 4:00pm [2026-12-05] 000416OV')
})
