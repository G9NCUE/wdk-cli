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
import { ErrorCode } from '../../../src/errors/index.js'

/** @type {Map<string, { seedPhrase: string, passphrase: string }>} */
const stored = new Map()
/** @type {string | undefined} */
let defaultWallet
let failDefault = false
const spawn = jest.fn()

jest.unstable_mockModule('../../../src/security/keyring.js', () => ({
  WalletKeyring: class {
    async store (seedPhrase, passphrase, name) { stored.set(name, { seedPhrase, passphrase }) }
    async exists (name) { return stored.has(name) }
    async list () { return [...stored.keys()] }
  }
}))
jest.unstable_mockModule('../../../src/services/config-service.js', () => ({
  configService: {
    getDefaultWallet: () => defaultWallet,
    setDefaultWallet: (name) => {
      if (failDefault) throw new Error('EACCES')
      defaultWallet = name
    }
  }
}))
jest.unstable_mockModule('node:child_process', () => ({ spawn }))

const { requestCreate } = await import('../../../src/mcp/create-page.js')

const GOOD = { passphrase: 'long enough', confirm: 'long enough' }

/** @type {Promise<string>} */
let opened

beforeEach(() => {
  jest.resetAllMocks()
  stored.clear()
  defaultWallet = undefined
  failDefault = false
  opened = new Promise((resolve) => {
    spawn.mockImplementation((_command, args) => {
      resolve(args.at(-1))
      return Object.assign(new EventEmitter(), { unref: () => {} })
    })
  })
})

// A page outlives the test that opened it: one left open would fail the tests after it.
afterEach(async () => {
  jest.useRealTimers()
  for (const [, args] of spawn.mock.calls) await visit(args.at(-1), { action: 'cancel' }).catch(() => {})
})

/**
 * Sends a request to the page, as a browser on it would.
 *
 * @param {string} url - The page's URL.
 * @param {Record<string, string>} [form] - Form fields to POST; omit for a GET.
 * @returns {Promise<{ status: number, body: string }>} The response.
 */
function visit (url, form) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: form ? 'POST' : 'GET',
      headers: form ? { Origin: new URL(url).origin } : {}
    }, async (res) => resolve({ status: res.statusCode, body: await text(res) }))
    req.on('error', reject)
    req.end(form && new URLSearchParams(form).toString())
  })
}

/**
 * Calls `requestCreate` for a test that acts on the page before looking at the
 * outcome, which by then may already be a rejection.
 *
 * @param {string} name - The wallet name.
 * @returns {ReturnType<typeof requestCreate>} The pending result.
 */
function ask (name) {
  const result = requestCreate(name)
  result.catch(() => {})
  return result
}

describe('requestCreate', () => {
  it('rejects a name that is not a wallet name without opening a page', async () => {
    await expect(requestCreate('../escape')).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('rejects a name that is taken without opening a page', async () => {
    stored.set('main', { seedPhrase: 'x', passphrase: 'y' })

    await expect(requestCreate('main')).rejects.toMatchObject({ code: ErrorCode.WALLET_EXISTS })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('names the wallet on the page and asks for the passphrase twice', async () => {
    ask('trip')
    const { body } = await visit(await opened)

    expect(body).toContain('wallet named <strong>trip</strong>')
    expect(body.match(/type="password"/g)).toHaveLength(2)
  })

  it('tells the user which wallets they already have, and leaves out names that are not wallet names', async () => {
    stored.set('main', { seedPhrase: 'x', passphrase: 'y' })
    stored.set('<b>zzzz', { seedPhrase: 'x', passphrase: 'y' })
    ask('trip')
    const url = await opened

    const expected = '<p>You already have <strong>main</strong>. This adds another wallet, with its own seed phrase.</p>'
    expect((await visit(url)).body).toContain(expected)
    expect((await visit(url, { passphrase: 'short' })).body).toContain(expected)
    expect((await visit(url)).body).not.toContain('zzzz')
  })

  it('says nothing of other wallets to someone who has none', async () => {
    ask('trip')

    expect((await visit(await opened)).body).not.toContain('You already have')
  })

  it('creates the wallet with the passphrase from the page, and shows the seed phrase there only', async () => {
    const result = ask('trip')
    const { body } = await visit(await opened, GOOD)

    const { seedPhrase, passphrase } = stored.get('trip')
    expect(passphrase).toBe('long enough')
    expect(seedPhrase.split(' ')).toHaveLength(12)
    expect(body).toContain(seedPhrase.split(' ').map((word) => `<li>${word}</li>`).join(''))

    expect(defaultWallet).toBe('trip')
    // All of it, so that neither the words nor the passphrase can be in it.
    await expect(result).resolves.toEqual({
      wallet: 'trip',
      created: true,
      isDefault: true,
      message: 'The seed phrase was shown to the user on the page: never ask for it. If they did not write it down, they can run in a terminal: wdk wallet export --name trip. The wallet is locked. Call unlock_wallet when you need it.'
    })
  })

  it('makes only the first wallet the default', async () => {
    defaultWallet = 'main'
    const result = ask('trip')
    await visit(await opened, GOOD)

    await expect(result).resolves.toMatchObject({ created: true, isDefault: false })
    expect(defaultWallet).toBe('main')
  })

  it('still shows the seed phrase when the wallet cannot be made the default', async () => {
    failDefault = true
    const result = ask('trip')
    const { body } = await visit(await opened, GOOD)

    expect(body).toContain(`<li>${stored.get('trip').seedPhrase.split(' ')[0]}</li>`)
    await expect(result).resolves.toMatchObject({ created: true, isDefault: false })
  })

  it.each([
    ['is short', { passphrase: 'seven77', confirm: 'seven77' }, 'Use at least 8 characters.'],
    ['is missing', {}, 'Use at least 8 characters.'],
    ['was typed differently the second time', { passphrase: 'long enough', confirm: 'long enougH' }, 'The two passphrases are not the same.']
  ])('asks again, and creates nothing, when the passphrase %s', async (_case, fields, message) => {
    const result = ask('trip')
    const url = await opened

    expect((await visit(url, fields)).body).toContain(`<p id="error">${message}</p>`)
    expect(stored.size).toBe(0)

    await visit(url, GOOD)
    await expect(result).resolves.toMatchObject({ created: true })
  })

  it('creates nothing when the user cancels', async () => {
    const result = ask('trip')
    const { body } = await visit(await opened, { action: 'cancel', ...GOOD })

    expect(body).toContain('Wallet not created')
    await expect(result).rejects.toMatchObject({ code: ErrorCode.USER_DECLINED })
    expect(stored.size).toBe(0)
  })

  it('does not replace a wallet that took the name while the page was open', async () => {
    const result = ask('trip')
    const url = await opened
    stored.set('trip', { seedPhrase: 'theirs', passphrase: 'theirs' })

    const { body } = await visit(url, GOOD)

    expect(body).toContain('No wallet was created.')
    await expect(result).rejects.toMatchObject({ code: ErrorCode.WALLET_EXISTS })
    expect(stored.get('trip').seedPhrase).toBe('theirs')
  })

  it('says to use the terminal when no browser can be opened', async () => {
    spawn.mockImplementation(() => {
      const browser = Object.assign(new EventEmitter(), { unref: () => {} })
      setImmediate(() => browser.emit('error', new Error('no browser')))
      return browser
    })

    await expect(requestCreate('trip')).rejects.toMatchObject({
      code: ErrorCode.USER_UNREACHABLE,
      suggestion: 'Ask the user to run in a terminal: wdk wallet create --name trip'
    })
  })

  it('tells a later call that the wallet was created, when the user took longer than one call waits', async () => {
    jest.useFakeTimers()
    const first = ask('trip')
    const url = await opened
    await jest.advanceTimersByTimeAsync(45_000)
    await expect(first).resolves.toMatchObject({ created: false, message: expect.stringContaining('has not finished yet') })

    await visit(url, GOOD)

    await expect(requestCreate('trip')).resolves.toMatchObject({ created: true, isDefault: true })
    expect(spawn).toHaveBeenCalledTimes(1)
    await expect(requestCreate('trip')).rejects.toMatchObject({ code: ErrorCode.WALLET_EXISTS })
  })

  it('asks again, rather than report a wallet that was deleted since the user made it', async () => {
    jest.useFakeTimers()
    const first = ask('trip')
    const url = await opened
    await jest.advanceTimersByTimeAsync(45_000)
    await first
    await visit(url, GOOD)
    stored.clear()

    const again = new Promise((resolve) => { spawn.mockImplementation((_command, args) => { resolve(args.at(-1)); return Object.assign(new EventEmitter(), { unref: () => {} }) }) })
    const second = ask('trip')

    expect((await visit(await again)).body).toContain('Create wallet?')
    await visit(await again, { action: 'cancel' })
    await expect(second).rejects.toMatchObject({ code: ErrorCode.USER_DECLINED })
  })
})
