import assert from 'node:assert/strict'
import test from 'node:test'
import { mpCopies, mpReplyTo, sendVanEmail, vanSenders } from './van-post.js'
import { contactState } from './van-routes.js'

const KEYS = ['VAN_EMAIL_FROM', 'RESEND_FROM_CONTACT', 'SGK_EMAIL_FROM', 'RESEND_FROM_MARKETING', 'RESEND_API_KEY', 'VAN_EMAIL_TEST_TO', 'VAN_EMAIL_REPLY_TO', 'WAREHOUSE_ENV']

function withEnv(values: Record<string, string>, run: () => Promise<void> | void) {
  const before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
  for (const key of KEYS) delete process.env[key]
  Object.assign(process.env, values)
  const restore = () => { for (const key of KEYS) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key] } }
  return Promise.resolve().then(run).finally(restore)
}

function fakeResend(statuses: number[]) {
  const sent: any[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (_url: any, init: any) => {
    sent.push(JSON.parse(init.body))
    return new Response('{}', { status: statuses[sent.length - 1] ?? 200 })
  }) as any
  return { sent, restore: () => { globalThis.fetch = real } }
}

test('deliveries is the sender, with an address the service already uses behind it', () => withEnv({ SGK_EMAIL_FROM: 'Warehouse <warehouse@bisleydirect.co.uk>' }, () => {
  assert.deepEqual(vanSenders(), ['Bisley Shop <deliveries@bisleydirect.co.uk>', 'Bisley Shop <warehouse@bisleydirect.co.uk>'])
}))

test('VAN_EMAIL_FROM comes first when set', () => withEnv({ VAN_EMAIL_FROM: 'Vans <vans@bisleydirect.co.uk>' }, () => {
  assert.deepEqual(vanSenders(), ['Vans <vans@bisleydirect.co.uk>', 'Bisley Shop <deliveries@bisleydirect.co.uk>'])
}))

test('a refused sender falls back to the next, and replies go to the orders mailbox', () => withEnv({ RESEND_API_KEY: 'k', SGK_EMAIL_FROM: 'warehouse@bisleydirect.co.uk' }, async () => {
  const resend = fakeResend([403, 200])
  try {
    assert.equal(await sendVanEmail('sam@example.com', 'Hello', 'Text'), 'sam@example.com')
    assert.deepEqual(resend.sent.map((mail) => mail.from), ['Bisley Shop <deliveries@bisleydirect.co.uk>', 'Bisley Shop <warehouse@bisleydirect.co.uk>'])
    assert.equal(resend.sent[1].reply_to, 'orders@bisleydirect.co.uk')
  } finally { resend.restore() }
}))

test('emails to MP are copied to Matt and Mark, but a test address gets no copies', () => withEnv({ RESEND_API_KEY: 'k' }, async () => {
  delete process.env.MP_COPY_EMAILS
  assert.deepEqual(mpCopies(), ['matt@ovara.co.uk', 'mark@ovara.co.uk'])
  const resend = fakeResend([200, 200, 200])
  try {
    delete process.env.MP_REPLY_TO
    await sendVanEmail('mp@example.com', 'Hello', 'Text', mpCopies(), mpReplyTo())
    assert.deepEqual(resend.sent[0].cc, ['matt@ovara.co.uk', 'mark@ovara.co.uk'])
    assert.equal(resend.sent[0].reply_to, 'mark@ovara.co.uk')
    await sendVanEmail('sam@example.com', 'Hello', 'Text')
    assert.equal(resend.sent[1].cc, undefined)
    assert.equal(resend.sent[1].reply_to, 'orders@bisleydirect.co.uk')
    process.env.VAN_EMAIL_TEST_TO = 'test@example.com'
    await sendVanEmail('mp@example.com', 'Hello', 'Text', mpCopies())
    assert.equal(resend.sent[2].cc, undefined)
  } finally { resend.restore() }
}))

test('the pages MP opens from an email show no money', async () => {
  const { runPage } = await import('./van-driver.js')
  const { formPage, requestEmail, runSheetEmail } = await import('./van-schedule.js')
  const stop = { id: 'a', customerName: 'Sam', phone: '07000 000000', email: 'sam@example.com', addressLines: ['1 Test Street'], postcode: 'NP19 7SR', pickListNumber: 'PL-1', items: [{ qty: 1, title: 'Cabinet' }], load: { pieces: 1, weightKg: 30 }, outcome: null, roomOfChoice: false, notes: '', net: 499, total: 598.8, value: 499, price: 499 }
  const route = { name: 'Run', date: '2026-12-04', deliveryDate: '2026-12-05', status: 'OUT', stops: [stop], load: { pieces: 1, weightKg: 30 }, net: 499, total: 598.8, value: 499 } as any
  for (const text of [runPage(route), formPage(route, '2026-12-01'), requestEmail(route, 'https://x/schedule/t').text, runSheetEmail(route, 'https://x/run/t').text]) {
    assert.ok(!/£|499|598|ex VAT|inc VAT/i.test(text), text.slice(0, 200))
  }
})

test('a failure that is not about the sender is not retried', () => withEnv({ RESEND_API_KEY: 'k', SGK_EMAIL_FROM: 'warehouse@bisleydirect.co.uk' }, async () => {
  const resend = fakeResend([500])
  try {
    await assert.rejects(sendVanEmail('sam@example.com', 'Hello', 'Text'), /could not be sent \(500\)/)
    assert.equal(resend.sent.length, 1)
  } finally { resend.restore() }
}))

test('staging only ever sends to the test address', () => withEnv({ RESEND_API_KEY: 'k', WAREHOUSE_ENV: 'staging' }, async () => {
  const resend = fakeResend([])
  try {
    await assert.rejects(sendVanEmail('sam@example.com', 'Hello', 'Text'), /Staging does not send/)
    assert.equal(resend.sent.length, 0)
    process.env.VAN_EMAIL_TEST_TO = 'test@example.com'
    assert.equal(await sendVanEmail('sam@example.com', 'Hello', 'Text'), 'test@example.com')
    assert.deepEqual(resend.sent[0].to, ['test@example.com'])
  } finally { resend.restore() }
}))

const entry = (outcome: string, toldDate: string | null) => ({ outcome, toldDate }) as any

test('a customer who cannot do the day needs another day, until the drop moves', () => {
  assert.equal(contactState([entry('told', '2026-12-04'), entry('cannot_do', '2026-12-04')], '2026-12-04').status, 'cannot')
  assert.equal(contactState([entry('cannot_do', '2026-12-04')], '2026-12-08').status, 'not_told')
  assert.equal(contactState([entry('cannot_do', '2026-12-04'), entry('confirmed', '2026-12-08')], '2026-12-08').status, 'confirmed')
  assert.equal(contactState([entry('told', '2026-12-04'), entry('no_answer', null)], '2026-12-04').status, 'told')
  assert.equal(contactState([entry('told', '2026-12-04')], '2026-12-08').status, 'retell')
})

test('an order is in stock when nothing on it waits for stock, even when unpaid or with no box', async () => {
  const { readiness } = await import('./van-routes.js')
  assert.equal(readiness({ waiting_on: [{ kind: 'packaging' }] } as any).inStock, true)
  assert.equal(readiness({ waiting_on: [{ kind: 'payment' }] } as any).inStock, true)
  assert.equal(readiness({ waiting_on: [{ kind: 'stock', sku: 'A', assigned: 0, need: 1 }] } as any).inStock, false)
  assert.equal(readiness(undefined).inStock, false)
})

test('the driver page lists every drop with directions and a photo button', async () => {
  const { runPage } = await import('./van-driver.js')
  const stop = (id: string, name: string, outcome: string | null) => ({ id, customerName: name, phone: '07000 000000', addressLines: ['1 Test Street', 'Newport'], postcode: 'NP19 7SR', pickListNumber: 'PL-1', items: [{ qty: 1, title: 'Cabinet' }], load: { pieces: 1 }, timing: null, roomOfChoice: false, notes: '', outcome, outcomeNote: '', proof: null })
  const html = runPage({ name: 'Run', date: '2026-12-04', deliveryDate: '2026-12-04', status: 'OUT', stops: [stop('a', 'Sam', null), stop('b', 'Alex', 'delivered')] } as any)
  assert.ok(html.includes('1. Sam') && html.includes('2. Alex'))
  assert.equal(html.split('maps/dir/?api=1&destination=1%20Test%20Street%2C%20Newport%2C%20NP19%207SR').length - 1, 1)
  assert.equal(html.split('<span>Take photo</span><input type="file" accept="image/*" capture="environment">').length - 1, 1)
})

test('the map on MP pages shows the drops and the road, with nothing to edit and no money', async () => {
  const { mapBlock } = await import('./van-page-map.js')
  const { runPage } = await import('./van-driver.js')
  const { formPage } = await import('./van-schedule.js')
  const map = { depot: { lat: 51.7, lng: -3 }, stops: [{ lat: 51.6, lng: -2.9, drop: 1, label: 'Sam </script>, NP19 7SR' }], line: [[51.7, -3], [51.6, -2.9]] as [number, number][], roads: true }
  const html = mapBlock(map)
  assert.ok(html.includes('id="run-map"') && html.includes('"drop":1'))
  // A label cannot close the script, and the map has no way to change the run.
  assert.equal(html.split('</script>').length - 1, 2)
  assert.ok(!/£|draggable|contenteditable|<form|<button|fetch\(/i.test(html))
  assert.equal(mapBlock(null), '')
  assert.equal(mapBlock({ ...map, stops: [] }), '')
  const stop = { id: 'a', customerName: 'Sam', phone: '', addressLines: ['1 Test Street'], postcode: 'NP19 7SR', pickListNumber: 'PL-1', items: [{ qty: 1, title: 'Cabinet' }], load: { pieces: 1, weightKg: 30 }, outcome: null, roomOfChoice: false, notes: '' }
  const route = { name: 'Run', date: '2026-12-04', deliveryDate: '2026-12-05', status: 'PLANNED', stops: [stop] } as any
  assert.ok(runPage(route, '', map).includes('id="run-map"') && !runPage(route).includes('id="run-map"'))
  assert.ok(formPage(route, '2026-12-01', '', map).includes('id="run-map"') && !formPage(route, '2026-12-01').includes('id="run-map"'))
})

test('MP pages show each product with its picture, and the drive to each drop', async () => {
  const { itemsBlock, legWords, totalWords } = await import('./van-page-map.js')
  const { runPage } = await import('./van-driver.js')
  const { formPage } = await import('./van-schedule.js')
  const items = [{ sku: 'A', title: 'Cabinet <b>', qty: 2, weightKg: 30, heavy: true, sizeKnown: true, thumbnail: 'https://example.com/a.jpg' }, { sku: 'B', title: 'Plinth', qty: 1, weightKg: 5, heavy: false, sizeKnown: true, thumbnail: 'javascript:alert(1)' }]
  const html = itemsBlock(items)
  assert.ok(html.includes('src="https://example.com/a.jpg"') && html.includes('2 x Cabinet &lt;b&gt;') && html.includes('1 x Plinth'))
  assert.ok(!html.includes('javascript:'))
  const timing = { driveMinutes: 85, km: 40, arrive: '09:25', depart: '09:35', breakAfter: false }
  assert.equal(legWords({ timing }), '25 mi · 1 h 25 min')
  assert.equal(legWords({ timing: null }), '')
  const totals = { stops: 1, workMinutes: 95, driveMinutes: 85, unloadMinutes: 10, breakMinutes: 0, km: 40, finish: '09:35', overMinutes: 0, spareMinutes: 0 }
  assert.equal(totalWords({ totals } as any), '25 miles · 1 h 25 min driving · 1 h 35 min estimated in total')
  const stop = { id: 'a', customerName: 'Sam', phone: '', addressLines: ['1 Test Street'], postcode: 'NP19 7SR', pickListNumber: 'PL-1', items, load: { pieces: 3, weightKg: 65 }, outcome: null, roomOfChoice: false, notes: '', timing }
  const route = { name: 'Run', date: '2026-12-04', deliveryDate: '2026-12-05', status: 'PLANNED', stops: [stop], totals } as any
  for (const page of [runPage(route), formPage(route, '2026-12-01')]) {
    assert.ok(page.includes('25 mi · 1 h 25 min') && page.includes('a.jpg') && page.includes('estimated in total'))
    assert.ok(!page.includes('£'))
  }
  assert.ok(!formPage(route, '2026-12-01').includes('Sam'))
})

test('the furthest drop is given above the map', async () => {
  const { mapBlock } = await import('./van-page-map.js')
  const map = { depot: { lat: 51.7, lng: -3 }, stops: [{ lat: 51.6, lng: -2.9, drop: 1, label: 'NP19 7SR' }], line: [] as [number, number][], roads: true }
  const html = mapBlock({ ...map, furthest: { drop: 1, km: 100, minutes: 95 } })
  assert.ok(html.indexOf('Furthest drop: <strong>62 miles</strong> from the warehouse · 1 h 35 min (drop 1)') < html.indexOf('id="run-map"'))
  assert.ok(html.indexOf('Furthest drop') >= 0 && !mapBlock(map).includes('Furthest drop'))
})

test('each product on MP pages gives its size and weight where known', async () => {
  const { itemsBlock, sizeWords } = await import('./van-page-map.js')
  const item = { sku: 'A', title: 'Cabinet', qty: 2, weightKg: 30.25, heavy: true, sizeKnown: true, widthMm: 470, depthMm: 622, heightMm: 711 }
  assert.equal(sizeWords(item), 'W 470 x D 622 x H 711 mm · 30.3 kg each')
  assert.equal(sizeWords({ ...item, qty: 1, widthMm: null }), '30.3 kg')
  assert.equal(sizeWords({ ...item, weightKg: null, heightMm: null }), '')
  assert.ok(itemsBlock([item]).includes('W 470 x D 622 x H 711 mm'))
})

test('each row on the dates page links to directions for its postcode only', async () => {
  const { formPage } = await import('./van-schedule.js')
  const stop = { id: 'a', customerName: 'Sam', addressLines: ['1 Test Street'], postcode: 'NP19 7SR', items: [], load: { pieces: 1, weightKg: 30 } }
  const html = formPage({ name: 'Run', date: '2026-12-04', deliveryDate: '', stops: [stop, { ...stop, postcode: '' }] } as any, '2026-12-01')
  assert.equal(html.split('google.com/maps/dir/?api=1&destination=NP19%207SR').length - 1, 1)
  assert.equal(html.split('>Directions</a>').length - 1, 1)
  assert.ok(!html.includes('Test%20Street') && !html.includes('Sam'))
})

test('the dates page lets MP ask to remove a drop and add an offered nearby order', async () => {
  const { formPage } = await import('./van-schedule.js')
  const { mapBlock } = await import('./van-page-map.js')
  const stop = { id: '11111111-1111-4111-8111-111111111111', customerName: 'Sam', addressLines: ['1 Test Street'], postcode: 'NP19 7SR', items: [], load: { pieces: 1, weightKg: 30 }, removalAsked: null }
  const asked = { ...stop, id: '22222222-2222-4222-8222-222222222222', removalAsked: { at: '2026-12-04T10:00:00Z', note: '' } }
  const extra = { pickListId: '33333333-3333-4333-8333-333333333333', pickListNumber: 'PL-20261204-0009', postcode: 'CF10 1EP', pieces: 2, weightKg: 61.4, milesOff: 3, items: [{ sku: 'A', title: 'Cabinet', qty: 2, weightKg: 30, heavy: true, sizeKnown: true }], lat: 51.5, lng: -3.2 }
  const route = { name: 'Run', date: '2026-12-08', deliveryDate: '', stops: [stop, asked] } as any
  const html = formPage(route, '2026-12-01', '', null, [extra])
  assert.ok(html.includes(`name="remove" value="${stop.id}" style="display:inline;width:auto;margin:0">`))
  assert.ok(html.includes(`name="remove" value="${asked.id}" style="display:inline;width:auto;margin:0" checked>`))
  assert.ok(html.includes('Optional extras') && html.includes(`name="add" value="${extra.pickListId}"`))
  assert.ok(html.includes('CF10 1EP, 2 pieces, about 61 kg') && html.includes('3 miles off the route') && html.includes('2 x Cabinet'))
  // The extras give no order number, name or money.
  assert.ok(!html.includes('PL-20261204-0009') && !html.includes('Sam') && !html.includes('£'))
  assert.ok(!formPage(route, '2026-12-01').includes('Optional extras'))
  const map = { depot: { lat: 51.7, lng: -3 }, stops: [{ lat: 51.6, lng: -2.9, drop: 1, label: 'NP19 7SR' }], line: [] as [number, number][], roads: true, extras: [{ lat: 51.5, lng: -3.2, label: 'CF10 1EP' }] }
  assert.ok(mapBlock(map).includes('"extras":[{"lat":51.5') && mapBlock(map).includes('Optional extra: '))
})

test('optional extras are orders over 100 pounds, late ones first, then nearest the road', async () => {
  const { rankExtras } = await import('./van-schedule.js')
  const facts: Record<string, { net: number | null; late: boolean; dueBy: string }> = {
    cheap: { net: 100, late: true, dueBy: '2026-11-01' },
    unknown: { net: null, late: true, dueBy: '2026-11-01' },
    near: { net: 250, late: false, dueBy: '2026-12-20' },
    far: { net: 250, late: false, dueBy: '2026-12-10' },
    late: { net: 101, late: true, dueBy: '2026-11-28' },
    later: { net: 500, late: true, dueBy: '2026-11-20' },
  }
  const near = [{ id: 'cheap', milesOff: 0 }, { id: 'unknown', milesOff: 0 }, { id: 'far', milesOff: 9 }, { id: 'near', milesOff: 1 }, { id: 'late', milesOff: 2 }, { id: 'later', milesOff: 8 }]
  assert.deepEqual(rankExtras(near, (order) => facts[order.id]).map((order) => order.id), ['later', 'late', 'near', 'far'])
  const many = Array.from({ length: 9 }, (_, i) => ({ id: 'near', milesOff: i }))
  assert.equal(rankExtras(many, (order) => facts[order.id]).length, 5)
})
