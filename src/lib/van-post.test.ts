import assert from 'node:assert/strict'
import test from 'node:test'
import { sendVanEmail, vanSenders } from './van-post.js'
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
