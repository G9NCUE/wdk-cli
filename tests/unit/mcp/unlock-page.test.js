// Copyright 2026 Tether Operations Limited
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { EventEmitter } from 'node:events'
import { request } from 'node:http'
import { text } from 'node:stream/consumers'
import { jest } from '@jest/globals'
import { WdkCliError, ErrorCode } from '../../../src/errors/index.js'

const daemonClient = {
  requireUnlocked: jest.fn(),
  ensureRunning: jest.fn(),
  unlockWallet: jest.fn(),
  lockWallet: jest.fn()
}
const spawn = jest.fn()

jest.unstable_mockModule('../../../src/daemon/client.js', () => ({ daemonClient }))
jest.unstable_mockModule('../../../src/services/config-service.js', () => ({
  configService: { getDefaultWallet: () => 'main' }
}))
jest.unstable_mockModule('node:child_process', () => ({ spawn }))

const { requestUnlock } = await import('../../../src/mcp/unlock-page.js')

/** @type {EventEmitter} */
let browser
/** @type {Promise<string>} */
let opened

beforeEach(() => {
  jest.resetAllMocks()
  daemonClient.requireUnlocked.mockRejectedValue(new WdkCliError('locked', ErrorCode.WALLET_NOT_UNLOCKED))
  daemonClient.ensureRunning.mockResolvedValue()
  browser = Object.assign(new EventEmitter(), { unref: () => {} })
  opened = new Promise((resolve) => {
    spawn.mockImplementation((_command, args) => {
      resolve(args.at(-1))
      return browser
    })
  })
})

// A page outlives the test that opened it: one left open would fail the tests after it.
afterEach(async () => {
  jest.useRealTimers()
  for (const [, args] of spawn.mock.calls) await visit(args.at(-1), { action: 'cancel' }).catch(() => {})
})

/**
 * Sends a request to the page. Uses `node:http` because `fetch` does not let a
 * caller set `Host`.
 *
 * @param {string} url - The page's URL.
 * @param {Record<string, string>} [form] - Form fields to POST; omit for a GET.
 * @param {Record<string, string>} [headers] - Headers overriding what a browser on the page sends.
 * @returns {Promise<{ status: number, body: string }>} The response.
 */
function visit (url, form, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: form ? 'POST' : 'GET',
      headers: { ...(form ? { Origin: new URL(url).origin } : {}), ...headers }
    }, async (res) => resolve({ status: res.statusCode, body: await text(res) }))
    req.on('error', reject)
    req.end(form && new URLSearchParams(form).toString())
  })
}

/**
 * Calls `requestUnlock` for a test that acts on the page before looking at the
 * outcome, which by then may already be a rejection.
 *
 * @param {string} [wallet] - The wallet name.
 * @returns {ReturnType<typeof requestUnlock>} The pending result.
 */
function ask (wallet) {
  const result = requestUnlock(wallet)
  result.catch(() => {})
  return result
}

describe('requestUnlock', () => {
  it('does not bother the user when the wallet is already unlocked', async () => {
    daemonClient.requireUnlocked.mockResolvedValue('main')

    await expect(requestUnlock()).resolves.toEqual({ wallet: 'main', unlocked: true })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('rejects an unknown wallet without opening a page', async () => {
    daemonClient.requireUnlocked.mockRejectedValue(new WdkCliError('missing', ErrorCode.KEY_NOT_FOUND))

    await expect(requestUnlock('nope')).rejects.toMatchObject({ code: ErrorCode.KEY_NOT_FOUND })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('unlocks with the passphrase and session length given on the page', async () => {
    const result = ask()
    const url = await opened
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/)
    const { body } = await visit(url)
    expect(body).toContain('unlock your WDK wallet <strong>main</strong>')
    expect(body).toContain('<form method="post">')
    expect(body).toMatch(/<input [^>]*name="passphrase" type="password"/)
    expect(body).toContain('name="minutes"')
    expect(body).toContain('<button name="action" value="cancel"')

    const page = await visit(url, { passphrase: 'p&ss wörd', minutes: '30' })

    expect(page.body).toContain('locks again in 30 minutes')
    expect(daemonClient.unlockWallet).toHaveBeenCalledWith('main', 'p&ss wörd', 30)
    await expect(result).resolves.toEqual({ wallet: 'main', unlocked: true, minutes: 30 })
    await expect(visit(url)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('lets the user retry a wrong passphrase', async () => {
    daemonClient.unlockWallet.mockRejectedValueOnce(new WdkCliError('wrong', ErrorCode.WRONG_PASSPHRASE))
    const result = ask()
    const url = await opened

    const page = await visit(url, { passphrase: 'typo', minutes: '60' })
    expect(page.body).toContain('Incorrect passphrase')
    expect(page.body).toContain('<option value="60" selected>')
    await visit(url, { passphrase: 'right', minutes: '60' })

    await expect(result).resolves.toMatchObject({ unlocked: true })
  })

  it.each(['0', '10080'])('refuses a session length the page does not offer: "%s"', async (minutes) => {
    ask()

    expect((await visit(await opened, { passphrase: 'p', minutes })).status).toBe(400)
    expect(daemonClient.unlockWallet).not.toHaveBeenCalled()
  })

  it('reports that the user declined', async () => {
    const result = ask()
    await visit(await opened, { action: 'cancel' })

    await expect(result).rejects.toMatchObject({
      code: ErrorCode.USER_DECLINED,
      message: "The user declined to unlock 'main'."
    })
    expect(daemonClient.unlockWallet).not.toHaveBeenCalled()
  })

  it('starts the daemon once when Unlock is pressed twice', async () => {
    let started
    daemonClient.ensureRunning.mockReturnValue(new Promise((resolve) => { started = resolve }))
    const result = ask()
    const url = await opened

    const clicks = [visit(url, { passphrase: 'p', minutes: '5' }), visit(url, { passphrase: 'p', minutes: '5' })]
    // Answered after both submissions, which are waiting for the daemon by now.
    await visit(url)
    started()

    for (const page of await Promise.all(clicks)) expect(page.body).toContain('Wallet unlocked')
    expect(daemonClient.ensureRunning).toHaveBeenCalledTimes(1)
    await expect(result).resolves.toMatchObject({ unlocked: true })
  })

  it('reports a daemon failure without showing it on the page', async () => {
    daemonClient.ensureRunning.mockRejectedValue(new Error('Failed to start wallet daemon'))
    const result = ask()

    const page = await visit(await opened, { passphrase: 'p', minutes: '5' })

    expect(page.status).toBe(500)
    expect(page.body).not.toContain('Failed to start')
    await expect(result).rejects.toThrow('Failed to start wallet daemon')
  })

  it.each([
    ['a guessed path', (url) => new URL('/guess', url).href, {}, 404],
    ['another host name', (url) => url, { Host: 'evil.example' }, 404],
    ['a form on another site', (url) => url, { Origin: 'https://evil.example' }, 403]
  ])('refuses %s', async (_name, target, headers, status) => {
    ask()

    const page = await visit(target(await opened), { passphrase: 'p', minutes: '5' }, headers)

    expect(page.status).toBe(status)
    expect(daemonClient.unlockWallet).not.toHaveBeenCalled()
  })

  it.each([
    ['is missing', () => browser.emit('error', new Error('ENOENT'))],
    ['fails', () => browser.emit('exit', 3)]
  ])('points to the terminal when the browser command %s', async (_name, breakBrowser) => {
    const result = ask()
    await opened
    breakBrowser()

    await expect(result).rejects.toMatchObject({
      code: ErrorCode.WALLET_LOCKED,
      message: "Could not open a browser to unlock 'main'.",
      suggestion: 'Ask the user to run in a terminal: wdk wallet unlock --name main'
    })
  })

  it('tries a corrected passphrase that is sent while the wrong one is checked', async () => {
    let refuse
    daemonClient.unlockWallet.mockReturnValueOnce(new Promise((_resolve, reject) => { refuse = () => reject(new WdkCliError('wrong', ErrorCode.WRONG_PASSPHRASE)) }))
    const result = ask()
    const url = await opened

    const wrong = visit(url, { passphrase: 'typo', minutes: '5' })
    while (!daemonClient.unlockWallet.mock.calls.length) await visit(url)
    const right = visit(url, { passphrase: 'right', minutes: '5' })
    await visit(url)
    refuse()

    expect((await wrong).body).toContain('Incorrect passphrase')
    expect((await right).body).toContain('Wallet unlocked')
    await expect(result).resolves.toMatchObject({ unlocked: true })
  })

  it('starts the daemon once when two wallets are unlocked at the same time', async () => {
    let started
    daemonClient.ensureRunning.mockReturnValue(new Promise((resolve) => { started = resolve }))
    const results = [ask('main'), ask('savings')]
    while (spawn.mock.calls.length < 2) await new Promise(setImmediate)

    const urls = spawn.mock.calls.map(([, args]) => args.at(-1))
    const submitted = urls.map((url) => visit(url, { passphrase: 'p', minutes: '5' }))
    for (const url of urls) await visit(url)
    started()

    await Promise.all(submitted)
    for (const result of results) await expect(result).resolves.toMatchObject({ unlocked: true })
    expect(daemonClient.ensureRunning).toHaveBeenCalledTimes(1)
  })

  it('asks for two wallets at once on separate pages', async () => {
    ask('main')
    const mainUrl = await opened
    const savings = ask('savings')
    while (spawn.mock.calls.length < 2) await new Promise(setImmediate)
    const savingsUrl = spawn.mock.calls[1][1].at(-1)

    await visit(savingsUrl, { passphrase: 'p', minutes: '5' })

    await expect(savings).resolves.toMatchObject({ wallet: 'savings', unlocked: true })
    expect(daemonClient.requireUnlocked).toHaveBeenCalledWith('savings')
    expect(daemonClient.unlockWallet).toHaveBeenCalledWith('savings', 'p', 5)
    expect((await visit(mainUrl)).body).toContain('unlock your WDK wallet <strong>main</strong>')
  })

  describe('when the user takes longer than one call waits', () => {
    /** @type {ReturnType<typeof requestUnlock>} */
    let first
    /** @type {string} */
    let url

    beforeEach(async () => {
      jest.useFakeTimers()
      first = ask()
      url = await opened
      await jest.advanceTimersByTimeAsync(45_000)
      await first
    })

    // A new page opens within the time of a round trip to the old one, dead or not.
    const letPageOpen = () => visit(url).catch(() => {})

    /**
     * Submits the passphrase, lets something happen while the daemon is still
     * unlocking, then lets the daemon finish.
     *
     * @param {() => Promise<unknown>} meanwhile - What happens in between.
     * @returns {Promise<string>} The page the submission ends on.
     */
    async function unlockWhile (meanwhile) {
      let finishUnlock
      daemonClient.unlockWallet.mockReturnValue(new Promise((resolve) => { finishUnlock = resolve }))
      ask()
      const submitted = visit(url, { passphrase: 'p', minutes: '240' })
      while (!daemonClient.unlockWallet.mock.calls.length) await visit(url)
      await meanwhile()
      finishUnlock()
      return (await submitted).body
    }

    it('locks the wallet again when the user cancels while it is being unlocked', async () => {
      const body = await unlockWhile(() => visit(url, { action: 'cancel' }))

      expect(body).toContain('Wallet not unlocked')
      expect(daemonClient.lockWallet).toHaveBeenCalledWith('main')
    })

    it('keeps the wallet unlocked when the page times out while it is being unlocked', async () => {
      const body = await unlockWhile(() => jest.advanceTimersByTimeAsync(135_000))

      expect(body).toContain('Wallet unlocked')
      expect(daemonClient.lockWallet).not.toHaveBeenCalled()
    })

    it('says to call again, which picks up the same page', async () => {
      await expect(first).resolves.toEqual({
        wallet: 'main',
        unlocked: false,
        message: 'The user has not answered yet. Ask them to finish on the page in their browser, which their AI app may first ask them to open, then call unlock_wallet again. If they closed the page, they can run in a terminal: wdk wallet unlock --name main'
      })

      const second = ask()
      await visit(url, { passphrase: 'p', minutes: '15' })

      await expect(second).resolves.toEqual({ wallet: 'main', unlocked: true, minutes: 15 })
      expect(spawn).toHaveBeenCalledTimes(1)
    })

    it('reports a refusal given between two calls, once', async () => {
      await visit(url, { action: 'cancel' })
      await jest.advanceTimersByTimeAsync(179_999)

      await expect(requestUnlock()).rejects.toThrow("The user declined to unlock 'main'.")

      ask()
      await letPageOpen()
      expect(spawn).toHaveBeenCalledTimes(2)
    })

    it('keeps a page opened after a refusal was reported', async () => {
      await visit(url, { action: 'cancel' })
      await jest.advanceTimersByTimeAsync(60_000)
      await requestUnlock().catch(() => {})
      ask()
      await letPageOpen()
      await jest.advanceTimersByTimeAsync(120_000)

      ask()
      await letPageOpen()
      expect(spawn).toHaveBeenCalledTimes(2)
    })

    it('forgets a refusal once the wallet was unlocked another way', async () => {
      await visit(url, { action: 'cancel' })
      daemonClient.requireUnlocked.mockResolvedValueOnce('main')
      await expect(requestUnlock()).resolves.toEqual({ wallet: 'main', unlocked: true })

      ask()
      await letPageOpen()
      expect(spawn).toHaveBeenCalledTimes(2)
    })

    it('keeps an open page when the wallet was unlocked another way', async () => {
      daemonClient.requireUnlocked.mockResolvedValueOnce('main')
      await requestUnlock()

      ask()
      await letPageOpen()
      expect(spawn).toHaveBeenCalledTimes(1)
    })

    it('says so when the page closes during a call', async () => {
      await jest.advanceTimersByTimeAsync(100_000)
      const last = ask()
      await jest.advanceTimersByTimeAsync(35_000)

      await expect(last).resolves.toEqual({
        wallet: 'main',
        unlocked: false,
        message: 'The user did not answer, so the page has closed. If they still want to unlock the wallet, call unlock_wallet again to open a new one.'
      })
    })

    it('forgets a refusal nobody asked about', async () => {
      await visit(url, { action: 'cancel' })
      await jest.advanceTimersByTimeAsync(180_000)

      ask()
      await letPageOpen()
      expect(spawn).toHaveBeenCalledTimes(2)
    })

    it('closes the page after three minutes and opens a new one on the next call', async () => {
      await jest.advanceTimersByTimeAsync(134_999)
      expect((await visit(url)).status).toBe(200)
      await jest.advanceTimersByTimeAsync(1)
      await expect(visit(url)).rejects.toMatchObject({ code: 'ECONNREFUSED' })

      ask()
      await letPageOpen()
      expect(spawn).toHaveBeenCalledTimes(2)
    })
  })
})

describe('requestUnlock with an AI app that can show links', () => {
  /**
   * @param {string} outcome - What comes of showing the link.
   * @returns {{ sendLink: jest.Mock, shown: Promise<string> }} The stand-in, and the link once it was sent.
   */
  function appAnswering (outcome) {
    let show
    const shown = new Promise((resolve) => { show = resolve })
    return { shown, sendLink: jest.fn(async (url) => { show(url); return outcome }) }
  }

  it('sends the link through the app and leaves the browser to it', async () => {
    const { sendLink, shown } = appAnswering('shown')
    const result = requestUnlock('main', undefined, sendLink)

    const url = await shown
    expect(sendLink).toHaveBeenCalledWith(url, expect.stringContaining("'main'"), expect.any(Promise))
    await visit(url, { passphrase: 'secret', minutes: '15' })

    await expect(result).resolves.toEqual({ wallet: 'main', unlocked: true, minutes: 15 })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('opens the browser itself when the app cannot show a link', async () => {
    const { sendLink, shown } = appAnswering('unavailable')
    const result = requestUnlock('main', undefined, sendLink)

    expect(await opened).toBe(await shown)
    await visit(await opened, { passphrase: 'secret', minutes: '15' })
    await expect(result).resolves.toMatchObject({ unlocked: true })
  })

  it('takes a refusal in the app for a refusal', async () => {
    const { sendLink, shown } = appAnswering('declined')

    await expect(requestUnlock('main', undefined, sendLink)).rejects.toMatchObject({ code: ErrorCode.USER_DECLINED })
    await expect(visit(await shown)).rejects.toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('closes the page when the user looks away from the app, without calling it a refusal', async () => {
    const { sendLink, shown } = appAnswering('dismissed')

    const result = await requestUnlock('main', undefined, sendLink)

    expect(result).toMatchObject({ unlocked: false, message: expect.stringContaining('the page has closed') })
    await expect(visit(await shown)).rejects.toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('requestUnlock with an AI app that is slow to answer', () => {
  /** @type {string} */
  let url
  /** @type {(outcome: string) => void} */
  let answer

  beforeEach(async () => {
    jest.useFakeTimers()
    let show
    const shown = new Promise((resolve) => { show = resolve })
    const sendLink = (link) => { show(link); return new Promise((resolve) => { answer = resolve }) }
    requestUnlock('main', undefined, sendLink).catch(() => {})
    url = await shown
  })

  it('gives the user the full time on the page, after the time they took to agree to open it', async () => {
    await jest.advanceTimersByTimeAsync(170_000)
    answer('shown')
    await jest.advanceTimersByTimeAsync(170_000)

    expect((await visit(url, { passphrase: 'secret', minutes: '15' })).body).toContain('Wallet unlocked')
  })

  it('opens no browser on a page that closed before the app gave up', async () => {
    await jest.advanceTimersByTimeAsync(180_000)
    answer('unavailable')
    await jest.advanceTimersByTimeAsync(0)

    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('wrong passphrases', () => {
  it('closes the page after five, so that its link does not serve for guessing', async () => {
    daemonClient.unlockWallet.mockRejectedValue(new WdkCliError('wrong', ErrorCode.WRONG_PASSPHRASE))
    const result = ask()
    const url = await opened

    for (let i = 0; i < 4; i++) {
      expect((await visit(url, { passphrase: 'guess', minutes: '15' })).body).toContain('Incorrect passphrase')
    }
    const last = await visit(url, { passphrase: 'guess', minutes: '15' })

    expect(last.body).toContain('Too many wrong passphrases')
    await expect(result).rejects.toMatchObject({ code: ErrorCode.WRONG_PASSPHRASE })
    await expect(visit(url, { passphrase: 'secret', minutes: '15' })).rejects.toThrow()
    expect(daemonClient.unlockWallet).toHaveBeenCalledTimes(5)
  })
})
