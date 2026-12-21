import { describe, expect, it } from 'vitest'
import { explorerTxUrl, pollTxStatus } from './txStatus'

function fakeClock() {
  let t = 0
  return { now: () => t, sleep: async (ms: number) => { t += ms } }
}

const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))

describe('pollTxStatus', () => {
  it('stops on included', async () => {
    const answers = ['pending', 'pending', 'included']
    const calls: string[] = []
    const outcome = await pollTxStatus('AB', {
      ...fakeClock(),
      fetchFn: ((url: string) => { calls.push(url); return reply(200, { status: answers.shift() }) }) as typeof fetch,
    })
    expect(outcome).toBe('included')
    expect(calls).toEqual(['/v1/tx/AB', '/v1/tx/AB', '/v1/tx/AB'])
  })

  it('stops on failed', async () => {
    const outcome = await pollTxStatus('AB', { ...fakeClock(), fetchFn: (() => reply(200, { status: 'failed' })) as typeof fetch })
    expect(outcome).toBe('failed')
  })

  it('gives up as pending at the ceiling', async () => {
    let calls = 0
    const outcome = await pollTxStatus('AB', {
      ...fakeClock(),
      intervalMs: 1000,
      timeoutMs: 5000,
      fetchFn: (() => { calls++; return reply(200, { status: 'pending' }) }) as typeof fetch,
    })
    expect(outcome).toBe('pending')
    expect(calls).toBe(5)
  })

  it('retries through network errors and 404s', async () => {
    const steps: Array<() => Promise<Response>> = [
      () => Promise.reject(new TypeError('network down')),
      () => reply(404, { error: 'Unknown transaction.' }),
      () => reply(200, { status: 'included' }),
    ]
    const outcome = await pollTxStatus('AB', { ...fakeClock(), fetchFn: (() => steps.shift()!()) as typeof fetch })
    expect(outcome).toBe('included')
  })
})

describe('explorerTxUrl', () => {
  it('fills the hash into the configured template', () => {
    expect(explorerTxUrl('ABC', 'https://x.test/tx/{hash}')).toBe('https://x.test/tx/ABC')
  })
  it('falls back to the default rebel-2 explorer', () => {
    expect(explorerTxUrl('ABC', '')).toBe('https://finder.terra-classic.hexxagon.io/rebel-2/tx/ABC')
  })
})
