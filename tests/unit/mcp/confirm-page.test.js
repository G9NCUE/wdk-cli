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
import { connect } from 'node:net'
import { text } from 'node:stream/consumers'
import { jest } from '@jest/globals'
import { WdkCliError, ErrorCode } from '../../../src/errors/index.js'

const requireUnlocked = jest.fn()
const previewSend = jest.fn()
const executeSend = jest.fn()
const previewSwap = jest.fn()
const executeSwap = jest.fn()
const signMessage = jest.fn()
const callMethod = jest.fn()
const spawn = jest.fn()

jest.unstable_mockModule('../../../src/daemon/client.js', () => ({ daemonClient: { requireUnlocked } }))
jest.unstable_mockModule('../../../src/actions/send.js', () => ({ previewSend, executeSend }))
jest.unstable_mockModule('../../../src/actions/swap.js', () => ({ previewSwap, executeSwap }))
jest.unstable_mockModule('../../../src/actions/message.js', () => ({ signMessage }))
jest.unstable_mockModule('../../../src/actions/method.js', () => ({ callMethod }))
jest.unstable_mockModule('../../../src/services/config-service.js', () => ({
  configService: { get: () => undefined, getDefaultWallet: () => 'savings' }
}))
jest.unstable_mockModule('node:child_process', () => ({ spawn }))

const { confirmSend, confirmSwap, confirmMessage, confirmMethod } = await import('../../../src/mcp/confirm-page.js')

const TO = '0x2222222222222222222222222222222222222222'
const FROM = '0x1111111111111111111111111111111111111111'
const SENT = { network: 'ethereum', txHash: '0xabc', to: TO }

/** Makes every test's payment a different one, so that none meets another's page. */
let amount = 1000
/** @type {Parameters<typeof confirmSend>[0]} */
let payment
/** @type {EventEmitter} */
let browser

beforeEach(() => {
  jest.resetAllMocks()
  browser = Object.assign(new EventEmitter(), { unref: () => {} })
  spawn.mockReturnValue(browser)
  previewSend.mockResolvedValue({
    to: TO,
    amountFormatted: '1 USDT',
    amountUsd: 1,
    estimatedFee: '100',
    estimatedFeeFormatted: '0.000021 ETH'
  })
  executeSend.mockResolvedValue(SENT)
  payment = { network: 'ethereum', index: 0, to: TO, amount: String(amount++) }
})

afterEach(async () => {
  jest.useRealTimers()
  delete process.env.WDK_MCP_CONFIRM
  for (const [, args] of spawn.mock.calls) await visit(args.at(-1), { action: 'cancel' }).catch(() => {})
})

/**
 * Sends what a browser on the page sends.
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
 * Sends the start of a form, as a browser on a slow connection would.
 *
 * @param {string} url - The page's URL.
 * @param {string} sent - The part of the 13 bytes that has arrived.
 * @returns {import('node:net').Socket} The connection, to send the rest on.
 */
function startForm (url, sent) {
  const { port, hostname, host, origin, pathname } = new URL(url)
  const socket = connect(Number(port), hostname)
  socket.write(`POST ${pathname} HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nContent-Length: 13\r\n\r\n${sent}`)
  return socket
}

const approve = async (url) => visit(url, { version: (await visit(url)).body.match(/name="version" value="(\d+)"/)[1] })
const cancel = (url) => visit(url, { action: 'cancel' })

/**
 * Starts a call and waits for its page.
 *
 * @template T
 * @param {() => Promise<T>} call - The call.
 * @param {number} [pages] - How many pages should have opened by then.
 * @returns {Promise<{ result: Promise<T>, url: string }>} The pending result and the page's URL.
 */
async function ask (call, pages = 1) {
  const result = call()
  let isSettled = false
  result.then(() => { isSettled = true }, () => { isSettled = true })
  while (spawn.mock.calls.length < pages) {
    if (isSettled) throw new Error(`settled without opening a page: ${JSON.stringify(await result)}`)
    await new Promise(setImmediate)
  }
  return { result, url: spawn.mock.calls.at(-1)[1].at(-1) }
}

/**
 * Makes `executeSend` wait until the test lets it finish.
 *
 * @returns {() => void} Lets it finish.
 */
function slowSend () {
  let finish
  executeSend.mockReturnValue(new Promise((resolve) => { finish = () => resolve(SENT) }))
  return finish
}

const started = async () => { while (!executeSend.mock.calls.length) await new Promise(setImmediate) }

describe('a payment', () => {
  it('is sent only once the user has approved what the page shows', async () => {
    const { result, url } = await ask(() => confirmSend(payment))
    const { body } = await visit(url)

    expect(body).toContain('<h1>Send 1 USDT (about $1.00)?</h1>')
    expect(body).toContain(`<dt>To</dt><dd class="code">${TO}</dd>`)
    for (const fact of ['Ethereum', 'about 0.000021 ETH', 'savings']) expect(body).toContain(`<dd>${fact}</dd>`)
    expect(executeSend).not.toHaveBeenCalled()

    const done = await approve(url)

    expect(done.body).toContain('<h1>Sent</h1>')
    expect(done.body).toContain('0xabc')
    expect(executeSend).toHaveBeenCalledWith({ ...payment, wallet: 'savings' })
    await expect(result).resolves.toEqual(SENT)
  })

  it('is not sent when the user cancels', async () => {
    const { result, url } = await ask(() => confirmSend(payment))

    expect((await cancel(url)).body).toContain('Nothing was done')
    await expect(result).rejects.toMatchObject({ code: ErrorCode.USER_DECLINED })
    expect(executeSend).not.toHaveBeenCalled()
  })

  it('is sent once when the button is pressed twice', async () => {
    const finish = slowSend()
    const { result, url } = await ask(() => confirmSend(payment))

    const clicks = [approve(url), approve(url)]
    await started()
    await visit(url)
    finish()

    for (const page of await Promise.all(clicks)) expect(page.body).toContain('<h1>Sent</h1>')
    expect(executeSend).toHaveBeenCalledTimes(1)
    await expect(result).resolves.toEqual(SENT)
  })

  it('shows that it was sent when the user cancels too late', async () => {
    const finish = slowSend()
    const { result, url } = await ask(() => confirmSend(payment))

    const approved = approve(url)
    await started()
    const cancelled = cancel(url)
    await visit(url)
    finish()

    expect((await cancelled).body).toContain('<h1>Sent</h1>')
    expect((await approved).body).toContain('<h1>Sent</h1>')
    await expect(result).resolves.toEqual(SENT)
  })

  it('uses one page for two calls that ask for the same thing', async () => {
    const { result, url } = await ask(() => confirmSend(payment))
    const second = confirmSend({ ...payment, wallet: 'savings' })
    await approve(url)

    await expect(result).resolves.toEqual(SENT)
    await expect(second).resolves.toEqual(SENT)
    expect(executeSend).toHaveBeenCalledTimes(1)
  })

  it('warns when exactly the same payment was approved before', async () => {
    const first = await ask(() => confirmSend(payment))
    expect((await visit(first.url)).body).not.toContain('Exactly this')
    await approve(first.url)
    await first.result

    const { result, url } = await ask(() => confirmSend(payment), 2)

    expect((await visit(url)).body).toMatch(/Exactly this was approved at .*, transaction 0xabc\. Approving again does it a second time\./)
    await cancel(url)
    await expect(result).rejects.toThrow(/declined to do it again\. Exactly this was approved at .*, transaction 0xabc\./)
    expect(executeSend).toHaveBeenCalledTimes(1)
  })

  it('says that it may have gone through when sending fails', async () => {
    executeSend.mockRejectedValue(new Error('timed out <b>'))
    const { result, url } = await ask(() => confirmSend(payment))

    const page = await approve(url)

    expect(page.status).toBe(500)
    expect(page.body).toContain('timed out &#60;b&#62;. It may still have gone through.')
    await expect(result).rejects.toThrow('timed out <b>. It may still have gone through.')
  })

  it('opens no page when it cannot be previewed', async () => {
    previewSend.mockRejectedValue(new WdkCliError('no funds', ErrorCode.INSUFFICIENT_BALANCE))

    await expect(confirmSend(payment)).rejects.toThrow('no funds')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('is refused when no browser can be opened', async () => {
    const { result } = await ask(() => confirmSend(payment))
    browser.emit('error', new Error('ENOENT'))

    await expect(result).rejects.toMatchObject({ code: ErrorCode.USER_UNREACHABLE })
    expect(executeSend).not.toHaveBeenCalled()
  })

  it('is not reported as undone when the browser closes while it is being sent', async () => {
    const finish = slowSend()
    const { result, url } = await ask(() => confirmSend(payment))
    const approved = approve(url)
    await started()

    browser.emit('exit', 1)
    finish()

    await approved
    await expect(result).resolves.toEqual(SENT)
  })

  it('asks again when the fee went up while the user was deciding', async () => {
    const { result, url } = await ask(() => confirmSend(payment))
    previewSend.mockResolvedValue({ to: TO, amountFormatted: '1 USDT', estimatedFee: '126', estimatedFeeFormatted: '0.000026 ETH' })

    expect((await approve(url)).body).toContain('The price changed while you were deciding')
    expect((await visit(url)).body).toContain('about 0.000026 ETH')
    expect(executeSend).not.toHaveBeenCalled()

    expect((await approve(url)).body).toContain('<h1>Sent</h1>')
    await expect(result).resolves.toEqual(SENT)
  })

  it('is not approved at a new price by the form that showed the old one', async () => {
    const { url } = await ask(() => confirmSend(payment))
    previewSend.mockResolvedValue({ to: TO, amountFormatted: '1 USDT', estimatedFee: '9000', estimatedFeeFormatted: '0.0019 ETH' })
    await visit(url, { version: '1' })

    // What a browser sends when the user reloads the page.
    expect((await visit(url, { version: '1' })).body).toContain('0.0019 ETH')
    expect(executeSend).not.toHaveBeenCalled()
  })

  it('is not sent when the user cancels while the price is checked', async () => {
    const { result, url } = await ask(() => confirmSend(payment))
    let finishQuote
    const quote = await previewSend()
    previewSend.mockReset().mockReturnValue(new Promise((resolve) => { finishQuote = () => resolve(quote) }))
    const approved = approve(url)
    while (!previewSend.mock.calls.length) await new Promise(setImmediate)

    expect((await cancel(url)).body).toContain('Nothing was done')
    finishQuote()

    expect((await approved).body).toContain('Nothing was done')
    await expect(result).rejects.toMatchObject({ code: ErrorCode.USER_DECLINED })
    expect(executeSend).not.toHaveBeenCalled()
  })

  it('is certain not to be sent when the wallet locked before the approval', async () => {
    const { result, url } = await ask(() => confirmSend(payment))
    requireUnlocked.mockRejectedValueOnce(new WdkCliError('Locked.', ErrorCode.WALLET_NOT_UNLOCKED))

    expect((await approve(url)).body).toContain('Locked. Nothing was done.')
    await expect(result).rejects.toMatchObject({ code: ErrorCode.WALLET_NOT_UNLOCKED, message: 'Locked.' })
    expect(executeSend).not.toHaveBeenCalled()

    const again = await ask(() => confirmSend(payment), 2)
    expect((await visit(again.url)).body).not.toContain('Exactly this')
  })

  it('is sent when the fee moved a little', async () => {
    const { result, url } = await ask(() => confirmSend(payment))
    previewSend.mockResolvedValue({ to: TO, amountFormatted: '1 USDT', estimatedFee: '125', estimatedFeeFormatted: '0.000026 ETH' })

    await approve(url)
    await expect(result).resolves.toEqual(SENT)
  })

  it('is not approved by a form that was cut off', async () => {
    const { url } = await ask(() => confirmSend(payment))
    const socket = startForm(url, 'act')
    await visit(url)
    socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(executeSend).not.toHaveBeenCalled()
  })

  it('is the same payment when only the capitals of the address differ', async () => {
    const to = '0xAbCdEf2222222222222222222222222222222222'
    const { url } = await ask(() => confirmSend({ ...payment, to }))
    const second = confirmSend({ ...payment, to: to.toLowerCase() })
    await approve(url)

    await expect(second).resolves.toEqual(SENT)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('is confirmed unless confirmation is exactly "off"', async () => {
    process.env.WDK_MCP_CONFIRM = 'on'
    await ask(() => confirmSend(payment))

    expect(executeSend).not.toHaveBeenCalled()
  })

  it('is sent without a page when confirmation is turned off', async () => {
    process.env.WDK_MCP_CONFIRM = 'off'

    await expect(confirmSend(payment)).resolves.toEqual(SENT)
    expect(spawn).not.toHaveBeenCalled()
  })

  describe('when the user takes longer than one call waits', () => {
    /** @type {string} */
    let url
    /** @type {ReturnType<typeof confirmSend>} */
    let first

    beforeEach(async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      ({ result: first, url } = await ask(() => confirmSend(payment)))
    })

    it('reports the payment to the next call and does not send it again', async () => {
      await jest.advanceTimersByTimeAsync(45_000)
      await expect(first).resolves.toEqual({
        success: false,
        status: 'waiting',
        message: 'The user has not answered yet. Ask them to finish on the page in their browser, then call send_token again with the same arguments.'
      })
      await approve(url)
      // The wallet can have locked again by now, which must not hide the result.
      requireUnlocked.mockRejectedValue(new WdkCliError('locked', ErrorCode.WALLET_NOT_UNLOCKED))
      await jest.advanceTimersByTimeAsync(3_599_000)

      await expect(confirmSend(payment)).resolves.toEqual({
        ...SENT,
        note: expect.stringMatching(/^This is the result of an earlier request\. Exactly this was approved at .*, transaction 0xabc\. Nothing new was done\./)
      })
      expect(executeSend).toHaveBeenCalledTimes(1)
      expect(spawn).toHaveBeenCalledTimes(1)
    })

    it('asks again, with a warning, once nobody came for the result for an hour', async () => {
      await jest.advanceTimersByTimeAsync(45_000)
      await approve(url)
      await jest.advanceTimersByTimeAsync(3_600_000)

      const again = await ask(() => confirmSend(payment), 2)
      expect((await visit(again.url)).body).toContain('Exactly this was approved at')
    })

    it('keeps the result when the client gave up on the call that was waiting', async () => {
      await jest.advanceTimersByTimeAsync(45_000)
      const abort = new AbortController()
      const second = confirmSend(payment, abort.signal)
      abort.abort()
      await approve(url)
      await second

      await expect(confirmSend(payment)).resolves.toMatchObject({ txHash: '0xabc', note: expect.any(String) })
      expect(executeSend).toHaveBeenCalledTimes(1)
    })

    it('tells a call an hour later that an earlier payment failed unclearly', async () => {
      await jest.advanceTimersByTimeAsync(45_000)
      executeSend.mockRejectedValue(new Error('timed out'))
      await approve(url)
      await jest.advanceTimersByTimeAsync(3_599_000)

      await expect(confirmSend(payment)).rejects.toThrow(
        'timed out. It may still have gone through. That is how an earlier request ended. Call again to ask the user now.'
      )
      const again = await ask(() => confirmSend(payment), 2)
      expect((await visit(again.url)).body).toContain('leaves open whether it went through. Approving again')
    })

    it('gives the user the full time again when the price changed', async () => {
      await jest.advanceTimersByTimeAsync(179_000)
      previewSend.mockResolvedValue({ to: TO, amountFormatted: '1 USDT', estimatedFee: '9000', estimatedFeeFormatted: '0.0019 ETH' })
      await approve(url)
      await jest.advanceTimersByTimeAsync(179_000)

      expect((await approve(url)).body).toContain('<h1>Sent</h1>')
    })

    it('is not sent when the form arrives after the page has closed', async () => {
      const socket = startForm(url, '')
      await visit(url)
      await jest.advanceTimersByTimeAsync(180_000)
      socket.write('approve=12345')

      expect(await text(socket)).toContain('This page has closed')
      expect(executeSend).not.toHaveBeenCalled()
    })

    it('does not call a payment expired while it is being sent', async () => {
      const finish = slowSend()
      const approved = approve(url)
      await started()

      await jest.advanceTimersByTimeAsync(45_000)
      await expect(first).resolves.toMatchObject({ success: false, status: 'working' })
      await jest.advanceTimersByTimeAsync(135_000)
      const second = confirmSend(payment)
      finish()

      expect((await approved).body).toContain('<h1>Sent</h1>')
      await expect(second).resolves.toEqual(SENT)
      expect(executeSend).toHaveBeenCalledTimes(1)
    })

    it('says that nothing was done when the page closes unanswered', async () => {
      await jest.advanceTimersByTimeAsync(150_000)
      const last = confirmSend(payment)
      await jest.advanceTimersByTimeAsync(30_000)

      await expect(last).resolves.toMatchObject({ success: false, status: 'expired' })
      await expect(approve(url)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
      expect(executeSend).not.toHaveBeenCalled()
    })
  })
})

describe('a swap or bridge', () => {
  /** @returns {Parameters<typeof confirmSwap>[0]} One no other test uses. */
  const swap = () => ({ kind: 'swap', network: 'ethereum', index: 0, fromToken: 'usdt', toToken: 'eth', amountIn: String(amount++) })
  const QUOTE = {
    protocol: 'velora',
    exactSide: 'in',
    inputAmount: '100000000',
    outputAmount: '1000',
    fees: { gas: '100' },
    payFormatted: '100 USDT',
    receiveFormatted: '0.05 ETH',
    receiveUsd: 99.5,
    feesFormatted: '0.001 ETH gas'
  }

  it.each([
    [{ kind: 'swap' }, {}, 'Swap 100 USDT for about 0.05 ETH?', ['your own account', 'about 0.05 ETH (about $99.50)']],
    [{ kind: 'swap', amountIn: undefined, amountOut: '0.05', recipient: TO }, { exactSide: 'out' }, 'Swap about 100 USDT for 0.05 ETH?', [TO, '0.05 ETH (about $99.50)']],
    [{ kind: 'swap', toNetwork: 'arbitrum' }, {}, 'Swap 100 USDT for about 0.05 ETH?', ['Arbitrum One']],
    [{ kind: 'bridge', toNetwork: 'arbitrum', toToken: 'usdt', recipient: '' }, {}, 'Move 100 USDT to Arbitrum One?', ['your own account']]
  ])('%j shows what is paid and who receives it', async (input, quote, title, facts) => {
    previewSwap.mockResolvedValue({ ...QUOTE, ...quote })
    executeSwap.mockResolvedValue({ txHash: '0xdef' })
    const { result, url } = await ask(() => confirmSwap({ ...swap(), ...input }))

    const { body } = await visit(url)
    expect(body).toContain(`<h1>${title}</h1>`)
    for (const fact of [...facts, '0.001 ETH gas', 'velora', 'Ethereum']) expect(body).toContain(`>${fact}</dd>`)

    await approve(url)
    await expect(result).resolves.toEqual({ txHash: '0xdef' })
  })

  it('runs through the protocol that was shown', async () => {
    previewSwap.mockResolvedValue(QUOTE)
    executeSwap.mockResolvedValue({ txHash: '0xdef' })
    const { url } = await ask(() => confirmSwap(swap()))
    await approve(url)

    expect(previewSwap).toHaveBeenLastCalledWith(expect.objectContaining({ protocol: 'velora' }))
    expect(executeSwap).toHaveBeenCalledWith(expect.objectContaining({ protocol: 'velora', wallet: 'savings' }))
  })

  it.each([
    ['brings less', {}, { outputAmount: '989' }, true],
    ['brings about the same', {}, { outputAmount: '990' }, false],
    ['costs more', { exactSide: 'out' }, { exactSide: 'out', inputAmount: '101000001' }, true],
    ['costs about the same', { exactSide: 'out' }, { exactSide: 'out', inputAmount: '101000000' }, false],
    ['costs more gas', {}, { fees: { gas: '126' } }, true],
    ['costs more for the bridge', { fees: { gas: '100', bridge: '1000' } }, { fees: { gas: '100', bridge: '1251' } }, true],
    ['has a new fee', {}, { fees: { gas: '100', bridge: '1' } }, true],
    ['costs more on top', { fees: [{ type: 'network', amount: '100', included: false }] }, { fees: [{ type: 'network', amount: '126', included: false }] }, true],
    ['has a higher fee that is already in the price', { fees: [{ type: 'protocol', amount: '100', included: true }] }, { fees: [{ type: 'protocol', amount: '900', included: true }] }, false]
  ])('that now %s', async (_name, first, later, asksAgain) => {
    previewSwap.mockResolvedValueOnce({ ...QUOTE, ...first }).mockResolvedValue({ ...QUOTE, ...later })
    executeSwap.mockResolvedValue({ txHash: '0xdef' })
    const { url } = await ask(() => confirmSwap(swap()))
    const { body } = await approve(url)

    expect(body.includes('The price changed')).toBe(asksAgain)
    expect(executeSwap).toHaveBeenCalledTimes(asksAgain ? 0 : 1)
  })

  it('is the same swap when the amount and tokens are written differently', async () => {
    previewSwap.mockResolvedValue(QUOTE)
    executeSwap.mockResolvedValue({ txHash: '0xdef' })
    const input = swap()
    const { url } = await ask(() => confirmSwap(input))
    const second = confirmSwap({ ...input, amountIn: `${input.amountIn}.0`, fromToken: 'USDT', toNetwork: 'ethereum' })
    await approve(url)

    await expect(second).resolves.toEqual({ txHash: '0xdef' })
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('is refused when the quote does not say what it costs', async () => {
    previewSwap.mockResolvedValue({ ...QUOTE, exactSide: 'out', inputAmount: '0' })

    await expect(confirmSwap(swap())).rejects.toMatchObject({ code: ErrorCode.QUOTE_REJECTED })
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('a message', () => {
  it('is shown in full, with nothing hidden in it', async () => {
    signMessage.mockResolvedValue({ signature: '0xsig' })
    const message = '\nLog in\n<script>x</script> & "pay\u{202e}1\u{200b}00\u{3164}"'
    const { result, url } = await ask(() => confirmMessage({ network: 'ethereum', index: 2, message }))

    const { body } = await visit(url)
    // A browser drops the first line break of a <pre>.
    expect(body).toContain('<pre>\n\nLog in\n&#60;script&#62;x&#60;/script&#62; &#38; &#34;pay\\u{202e}1\\u{200b}00\\u{3164}&#34;</pre>')
    expect(body).toContain('A signature can let someone else move your funds.')
    expect(body).toContain('<dd>savings, account 2</dd>')

    await approve(url)
    expect(signMessage).toHaveBeenCalledWith({ network: 'ethereum', index: 2, message, wallet: 'savings' })
    await expect(result).resolves.toEqual({ signature: '0xsig' })
  })
})

describe('a method', () => {
  const call = { network: 'ethereum', index: 0 }

  beforeEach(() => callMethod.mockResolvedValue({ result: 'ok' }))

  it('that only reads runs without asking', async () => {
    const read = { ...call, name: 'getAllowance', args: { token: TO, spender: TO } }

    await expect(confirmMethod(read)).resolves.toEqual({ result: 'ok' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('that changes something shows its arguments and waits for approval', async () => {
    const write = { ...call, name: 'approve', args: { token: TO, spender: FROM, amount: '5' } }
    const { result, url } = await ask(() => confirmMethod(write))

    const { body } = await visit(url)
    expect(body).toContain('<h1>Run approve?</h1>')
    expect(body).toContain('This can move your funds')
    expect(body).toContain(`<dt>spender</dt><dd class="code">${FROM}</dd><dt>amount</dt><dd>5</dd>`)
    expect(callMethod).not.toHaveBeenCalled()

    const { amount, spender, token } = write.args
    const reordered = confirmMethod({ ...write, args: { amount, spender, token } })
    await approve(url)
    await expect(result).resolves.toEqual({ result: 'ok' })
    await expect(reordered).resolves.toEqual({ result: 'ok' })
    expect(callMethod).toHaveBeenCalledTimes(1)
  })

  it('with invalid arguments is refused before asking', async () => {
    await expect(confirmMethod({ ...call, name: 'approve', args: { nope: '1' } })).rejects.toMatchObject({ code: ErrorCode.INVALID_ARGUMENT })
    expect(spawn).not.toHaveBeenCalled()
  })
})
