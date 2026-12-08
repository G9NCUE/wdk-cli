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

import { jest } from '@jest/globals'
import { connect } from 'node:net'
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encrypt } from '@tetherto/wdk-utils'

const tempDir = mkdtempSync(join(tmpdir(), 'wdk-daemon-test-'))
const SOCKET_PATH = join(tempDir, 'daemon.sock')
const PID_PATH = join(tempDir, 'daemon.pid')

const PASSPHRASE = 'correct-horse-battery-staple'
const SEED = 'cook voyage document eight skate token alien guide drink uncle term abuse'

/**
 * Writes a real encrypted seed file, so the daemon's own `deriveKey` and
 * `decryptWithKey` decide whether a passphrase is accepted.
 *
 * @param {string} name - The wallet name.
 * @returns {void}
 */
function writeWallet (name) {
  const dir = join(tempDir, 'wallets', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'seed.enc'), JSON.stringify(encrypt(SEED, PASSPHRASE)), 'utf8')
}

const constants = await import('../../../src/config/constants.js')
jest.unstable_mockModule('../../../src/config/constants.js', () => ({
  ...constants,
  getDaemonSocketPath: () => SOCKET_PATH,
  getDaemonPidPath: () => PID_PATH,
  getWalletPath: (name) => join(tempDir, 'wallets', name, 'seed.enc')
}))

const account = {
  getAddress: async () => '0x0F46D1988CDDB77Db96Fc548ae8E6D7642a60bC6',
  quoteSendTransaction: jest.fn(),
  sendTransaction: jest.fn(async () => ({ hash: '0xabc', fee: 1n })),
  transfer: jest.fn(async () => ({ hash: '0xdef', fee: 1n }))
}
/** @type {Record<string, unknown>} */
let sdkConfig = {}

jest.unstable_mockModule('../../../src/services/wdk-service.js', () => ({
  WdkService: class {
    createInstance () {}
    dispose () {}
    async getAccount () { return account }
  }
}))

const networks = await import('../../../src/config/networks.js')
jest.unstable_mockModule('../../../src/config/networks.js', () => ({
  ...networks,
  getSdkConfig: () => sdkConfig
}))

const { WalletDaemon } = await import('../../../src/daemon/server.js')
const { MAX_SESSION_TTL_MINUTES } = constants

/** @type {WalletDaemon} */
let daemon

/**
 * Sends one request over the socket and resolves the daemon's reply, exactly
 * as `DaemonClient` does: one newline-delimited JSON object each way.
 *
 * @param {Record<string, unknown>} request - The request to send.
 * @returns {Promise<Record<string, unknown>>} The parsed reply.
 */
function send (request) {
  return new Promise((resolve, reject) => {
    const socket = connect(SOCKET_PATH)
    let buffer = ''
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'))
    socket.on('data', (chunk) => {
      buffer += chunk.toString()
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      socket.destroy()
      resolve(JSON.parse(buffer.slice(0, newline)))
    })
    socket.on('error', reject)
  })
}

beforeAll(async () => {
  daemon = new WalletDaemon()
  await daemon.start()
})

afterAll(async () => {
  await daemon.close()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('the daemon IPC endpoint', () => {
  it('restricts the socket to the owner', () => {
    expect(statSync(SOCKET_PATH).mode & 0o077).toBe(0)
  })

  it('answers status without an unlocked wallet', async () => {
    const reply = await send({ action: 'status' })

    expect(reply.ok).toBe(true)
  })

  it('lists no wallets before any unlock', async () => {
    const reply = await send({ action: 'list_wallets' })

    expect(reply).toEqual({ ok: true, data: { wallets: [] } })
  })

  it('refuses an action it does not know', async () => {
    const reply = await send({ action: 'drain_funds' })

    expect(reply.ok).toBe(false)
  })

  it('refuses a send that names no recipient', async () => {
    const reply = await send({ action: 'send', network: 'ethereum' })

    expect(reply).toEqual({ ok: false, error: 'Missing required fields: network, to, amount' })
  })

  it('refuses a call_method that names no method', async () => {
    const reply = await send({ action: 'call_method', network: 'ethereum' })

    expect(reply).toEqual({ ok: false, error: 'Missing required field: method' })
  })

  it('refuses a sign_message that carries no message', async () => {
    const reply = await send({ action: 'sign_message', network: 'ethereum' })

    expect(reply).toEqual({ ok: false, error: 'Missing required field: message' })
  })

  it('refuses a verify_message that carries no signature', async () => {
    const reply = await send({ action: 'verify_message', network: 'ethereum', message: 'hi' })

    expect(reply).toEqual({ ok: false, error: 'Missing required fields: message, signature' })
  })

  it('refuses a get_transaction that carries no hash', async () => {
    const reply = await send({ action: 'get_transaction', network: 'ethereum' })

    expect(reply).toEqual({ ok: false, error: 'Missing required field: hash' })
  })

  it('refuses an unlock_wallet whose ttl it could not honour', async () => {
    writeWallet('ttl')

    const replies = await Promise.all(
      [-1, 1.5, MAX_SESSION_TTL_MINUTES + 1, '5'].map((ttl) =>
        send({ action: 'unlock_wallet', wallet: 'ttl', passphrase: PASSPHRASE, ttl })
      )
    )

    for (const reply of replies) {
      expect(reply.ok).toBe(false)
      expect(reply.error).toContain(`from 0 to ${MAX_SESSION_TTL_MINUTES}`)
    }
  })

  it('opens a session for the right passphrase', async () => {
    writeWallet('cold')

    const reply = await send({ action: 'unlock_wallet', wallet: 'cold', passphrase: PASSPHRASE, ttl: 1 })

    expect(reply).toEqual({
      ok: true,
      data: { message: "Wallet 'cold' unlocked", wallet: 'cold' }
    })
  })

  // A ttl past setTimeout's 32-bit range fires after 1ms, locking the wallet
  // at once. Raising MAX_SESSION_TTL_MINUTES beyond that must fail here.
  it('keeps a session open at the longest ttl it accepts', async () => {
    writeWallet('max')
    await send({
      action: 'unlock_wallet', wallet: 'max', passphrase: PASSPHRASE, ttl: MAX_SESSION_TTL_MINUTES
    })

    await new Promise((resolve) => setTimeout(resolve, 50))
    const { wallets } = (await send({ action: 'status' })).data

    expect(wallets.find((w) => w.name === 'max').ttlMs).toBe(MAX_SESSION_TTL_MINUTES * 60_000)
  })

  it('refuses the wrong passphrase on a locked wallet', async () => {
    writeWallet('locked')

    const reply = await send({ action: 'unlock_wallet', wallet: 'locked', passphrase: 'nope', ttl: 1 })

    expect(reply).toMatchObject({ ok: false, code: 'WRONG_PASSPHRASE' })
  })

  it('refuses the wrong passphrase on a wallet that is already unlocked', async () => {
    writeWallet('live')
    await send({ action: 'unlock_wallet', wallet: 'live', passphrase: PASSPHRASE, ttl: 1 })

    const reply = await send({ action: 'unlock_wallet', wallet: 'live', passphrase: 'nope', ttl: 2 })

    expect(reply).toMatchObject({ ok: false, code: 'WRONG_PASSPHRASE' })
  })

  it('leaves the session length alone when it refuses the passphrase', async () => {
    writeWallet('keep')
    await send({ action: 'unlock_wallet', wallet: 'keep', passphrase: PASSPHRASE, ttl: 1 })

    await send({ action: 'unlock_wallet', wallet: 'keep', passphrase: 'nope', ttl: 0 })
    const { wallets } = (await send({ action: 'status' })).data

    expect(wallets.find((w) => w.name === 'keep').ttlMs).toBe(60_000)
  })

  it('extends the session for the right passphrase', async () => {
    writeWallet('extend')
    await send({ action: 'unlock_wallet', wallet: 'extend', passphrase: PASSPHRASE, ttl: 1 })

    await send({ action: 'unlock_wallet', wallet: 'extend', passphrase: PASSPHRASE, ttl: 2 })
    const { wallets } = (await send({ action: 'status' })).data

    expect(wallets.find((w) => w.name === 'extend').ttlMs).toBe(120_000)
  })

  it('rejects a line that is not JSON instead of closing the connection', async () => {
    const reply = await new Promise((resolve, reject) => {
      const socket = connect(SOCKET_PATH)
      let buffer = ''
      socket.on('connect', () => socket.write('not json\n'))
      socket.on('data', (chunk) => {
        buffer += chunk.toString()
        if (!buffer.includes('\n')) return
        socket.destroy()
        resolve(JSON.parse(buffer.slice(0, buffer.indexOf('\n'))))
      })
      socket.on('error', reject)
    })

    expect(reply.ok).toBe(false)
  })
})

describe('the fee limit on a send of the native coin', () => {
  const request = { action: 'send', wallet: 'fees', network: 'ethereum', to: '0x891A8C100b681E7C3b9f1d882748C14695120245', amount: '1000' }

  beforeAll(async () => {
    writeWallet('fees')
    await send({ action: 'unlock_wallet', wallet: 'fees', passphrase: PASSPHRASE })
  })

  beforeEach(() => {
    jest.clearAllMocks()
    sdkConfig = { transferMaxFee: 5000000000000000 }
  })

  it('sends when the fee is at the limit', async () => {
    account.quoteSendTransaction.mockResolvedValue({ fee: 5000000000000000n })

    const reply = await send(request)

    expect(reply.ok).toBe(true)
    expect(account.sendTransaction).toHaveBeenCalledWith({ to: request.to, value: 1000n })
  })

  it('sends nothing when the fee is above the limit', async () => {
    account.quoteSendTransaction.mockResolvedValue({ fee: 6000000000000000n })

    const reply = await send(request)

    expect(reply).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' })
    expect(reply.error).toContain('the network fee is 0.006 ETH, above the limit of 0.005 ETH on ethereum')
    expect(reply.suggestion).toContain('--key transferMaxFee')
    expect(account.sendTransaction).not.toHaveBeenCalled()
  })

  it('names no coin for a smart account, which pays in another token', async () => {
    sdkConfig = { transferMaxFee: 5000000000000000, paymasterToken: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7' } }
    account.quoteSendTransaction.mockResolvedValue({ fee: 6000000000000000n })

    const reply = await send(request)

    expect(reply.error).toContain('6000000000000000 base units of the fee token')
    expect(reply.error).not.toContain('ETH')
  })

  it('names the native coin for a smart account told to pay in it', async () => {
    sdkConfig = { transferMaxFee: 5000000000000000, paymasterToken: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7' }, useNativeCoins: true }
    account.quoteSendTransaction.mockResolvedValue({ fee: 6000000000000000n })

    const reply = await send(request)

    expect(reply.error).toContain('0.006 ETH')
  })

  it('sends nothing, and says why, when the limit is not a whole number', async () => {
    sdkConfig = { transferMaxFee: 0.005 }

    const reply = await send(request)

    expect(reply).toMatchObject({ ok: false, code: 'INVALID_CONFIG' })
    expect(reply.error).toContain('transferMaxFee')
    expect(account.sendTransaction).not.toHaveBeenCalled()
  })

  it('leaves the check to the wallet module when that has its own limit', async () => {
    sdkConfig = { transferMaxFee: 5000000000000000, transactionMaxFee: 9000 }

    const reply = await send(request)

    expect(reply.ok).toBe(true)
    expect(account.quoteSendTransaction).not.toHaveBeenCalled()
  })

  it('does not quote a token transfer, which the wallet module limits itself', async () => {
    const reply = await send({ ...request, token: '0xdAC17F958D2ee523a2206206994597C13D831ec7' })

    expect(reply.ok).toBe(true)
    expect(account.quoteSendTransaction).not.toHaveBeenCalled()
  })
})
