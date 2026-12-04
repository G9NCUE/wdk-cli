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

import { callMethod } from '../actions/method.js'
import { signMessage } from '../actions/message.js'
import { previewSend, executeSend } from '../actions/send.js'
import { previewSwap, executeSwap } from '../actions/swap.js'
import { getNetworkConfig } from '../config/networks.js'
import { daemonClient } from '../daemon/client.js'
import { WdkCliError, ErrorCode } from '../errors/index.js'
import { configService } from '../services/config-service.js'
import { getMethod, validateMethodArgs } from '../services/methods.js'
import { toBaseUnits } from '../services/token-service.js'
import { askUser } from './page.js'

/** How much a fee may rise between the page and the approval before the user is asked again, in percent. */
const FEE_TOLERANCE = 25
/** The same for what a swap costs or brings. */
const PRICE_TOLERANCE = 1

const PRICE_CHANGED = 'The price changed while you were deciding. These are the new amounts.'

/**
 * What the page shows about an action. Every string is escaped when shown.
 *
 * @typedef {Object} Summary
 * @property {string} title - The question.
 * @property {[label: string, value: unknown][]} details - Facts to check, in order of importance.
 * @property {string} [text] - A longer text to read before deciding.
 * @property {string} [warning] - What could go wrong.
 * @property {string} button - The label of the button that approves.
 * @property {string} done - Shown once it has been carried out.
 * @property {Record<string, [amount: bigint, tolerance: number]>} [costs] - What it costs the user, each with the rise in percent they need not be asked about again. Something received counts as a negative cost.
 * @property {string} [protocol] - The protocol shown, which is the one to use.
 */

/**
 * @typedef {Object} NotDone
 * @property {false} success - The action has not been carried out, as far as is known.
 * @property {'waiting' | 'working' | 'expired'} status - What it is waiting for.
 * @property {string} message - What to do next.
 */

/**
 * @typedef {Object} Approval
 * @property {Date} at - When the user approved.
 * @property {string} [txHash] - The transaction, if there is one.
 * @property {boolean} [isUnclear] - Whether it failed in a way that leaves open if it went through.
 */

/**
 * When the user last approved an action and what came of it, by action. Kept as
 * long as the process runs, to warn them before they do it twice.
 *
 * @type {Map<string, Approval>}
 */
const approvals = new Map()

/**
 * Sends funds once the user has approved it on a page in their browser.
 *
 * @param {import('../actions/send.js').SendInput} input - The send parameters.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @returns {Promise<import('../actions/send.js').SendResult | NotDone>} The result, or what it is waiting for.
 */
export function confirmSend (input, signal) {
  return confirm({
    tool: 'send_token',
    input,
    identity: { to: sameCase(input.to), token: sameCase(input.token) },
    run: executeSend,
    describe: async (input) => {
      const preview = await previewSend(input)
      return {
        title: `Send ${preview.amountFormatted}${usd(preview.amountUsd)}?`,
        details: [
          ['To', preview.to],
          ['Fee', `about ${preview.estimatedFeeFormatted}${usd(preview.estimatedFeeUsd)}`],
          ...account(input)
        ],
        button: 'Send',
        done: 'Sent',
        costs: { fee: [BigInt(preview.estimatedFee), FEE_TOLERANCE] }
      }
    }
  }, signal)
}

/**
 * Swaps or bridges once the user has approved it on a page in their browser.
 *
 * @param {import('../actions/swap.js').SwapActionInput} input - The swap or bridge parameters.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @returns {Promise<import('../actions/swap.js').SwapResult | NotDone>} The result, or what it is waiting for.
 */
export async function confirmSwap (input, signal) {
  const isBridge = input.kind === 'bridge'
  const toNetwork = input.toNetwork || input.network
  return confirm({
    tool: isBridge ? 'bridge_token' : 'swap_token',
    input,
    identity: {
      toNetwork,
      fromToken: input.fromToken.toLowerCase(),
      toToken: input.toToken.toLowerCase(),
      amountIn: input.amountIn && toBaseUnits(input.network, input.fromToken, input.amountIn),
      amountOut: input.amountOut && toBaseUnits(toNetwork, input.toToken, input.amountOut),
      recipient: sameCase(input.recipient)
    },
    run: executeSwap,
    describe: async (input) => {
      const preview = await previewSwap(input)
      const isExactOut = preview.exactSide === 'out'
      const paid = BigInt(preview.inputAmount)
      if (paid === 0n) {
        throw new WdkCliError('The quote does not say what this costs.', ErrorCode.QUOTE_REJECTED, 'Give amountIn instead of amountOut.')
      }
      const received = `${isExactOut ? '' : 'about '}${preview.receiveFormatted}`
      const destination = getNetworkConfig(toNetwork).displayName
      /** @type {Summary['details']} */
      const details = [
        ['Received by', input.recipient || 'your own account'],
        ['Amount received', `${received}${usd(preview.receiveUsd)}`],
        ['Fees', [preview.feesFormatted, preview.feesIncludedFormatted].filter(Boolean).join(', ') || 'not given'],
        ['Through', preview.protocol],
        ...account(input)
      ]
      // The title of a bridge already names it.
      if (!isBridge && toNetwork !== input.network) details.push(['To network', destination])
      return {
        title: isBridge
          ? `Move ${preview.payFormatted} to ${destination}?`
          : `Swap ${isExactOut ? 'about ' : ''}${preview.payFormatted} for ${received}?`,
        details,
        button: isBridge ? 'Move' : 'Swap',
        done: isBridge ? 'On its way' : 'Swap sent',
        costs: {
          ...feesOnTop(preview.fees),
          price: [isExactOut ? paid : -BigInt(preview.outputAmount), PRICE_TOLERANCE]
        },
        protocol: preview.protocol
      }
    }
  }, signal)
}

/**
 * Signs a message once the user has approved it on a page in their browser.
 *
 * @param {import('../actions/message.js').SignMessageInput} input - The signing parameters.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @returns {Promise<import('../actions/message.js').SignMessageResult | NotDone>} The signature, or what it is waiting for.
 */
export function confirmMessage (input, signal) {
  return confirm({
    tool: 'sign_message',
    input,
    run: signMessage,
    describe: async (input) => ({
      title: 'Sign this message?',
      text: input.message,
      details: account(input),
      warning: 'A signature can let someone else move your funds. Sign only if you know what this is for.',
      button: 'Sign',
      done: 'Signed'
    })
  }, signal)
}

/**
 * Calls a wallet module's method. One that changes something is called once the
 * user has approved it on a page in their browser.
 *
 * @param {import('../actions/method.js').CallMethodInput} input - The call parameters.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @returns {Promise<import('../actions/method.js').CallMethodResult | NotDone>} The result, or what it is waiting for.
 */
export async function confirmMethod (input, signal) {
  const method = getMethod(input.network, input.name)
  if (method.kind === 'read') return callMethod(input)
  const args = Object.entries(input.args ?? {})
  validateMethodArgs(method, Object.fromEntries(args))
  return confirm({
    tool: 'call_method',
    input,
    identity: { args: args.toSorted() },
    run: callMethod,
    describe: async (input) => ({
      title: `Run ${input.name}?`,
      details: [...args, ...account(input)],
      warning: 'This can move your funds, and there is no preview of what it costs.',
      button: 'Run',
      done: 'Done'
    })
  }, signal)
}

/**
 * Something to carry out once the user has approved it.
 *
 * @template I, R
 * @typedef {Object} Action
 * @property {string} tool - The MCP tool that was called.
 * @property {I} input - The parameters.
 * @property {object} [identity] - Parameters in one spelling, for those an agent can write in several.
 * @property {(input: I) => Promise<R>} run - Carries it out.
 * @property {(input: I) => Promise<Summary>} describe - Describes it to the user, at current prices.
 */

/**
 * Carries out an action once the user has approved it.
 *
 * @template {{ network: string, wallet?: string }} I
 * @template {object} R
 * @param {Action<I, R>} action - The action.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @returns {Promise<(R & { note?: string }) | NotDone>} The result, or what it is waiting for.
 * @throws {WdkCliError} USER_DECLINED when the user declines.
 * @throws {WdkCliError} USER_UNREACHABLE when no browser could be opened to ask them.
 */
async function confirm ({ tool, input, identity, run, describe }, signal) {
  // Set by whoever configures the server, for a wallet that has to work unattended.
  if (process.env.WDK_MCP_CONFIRM === 'off') return run(input)

  // What the user approves is what runs, even if the default wallet changes meanwhile.
  const wallet = input.wallet || configService.getDefaultWallet()
  let fixed = { ...input, wallet }
  const key = JSON.stringify([tool, Object.entries({ ...fixed, ...identity }).sort()])
  const before = approvals.get(key)
  /** @type {Summary} */
  let shown
  // Says which amounts a form showed, so that one with old amounts cannot approve new ones.
  let version = 1

  const reply = await askUser({
    key,
    prepare: async () => {
      await daemonClient.requireUnlocked(wallet)
      shown = await describe(fixed)
      if (shown.protocol) fixed = { ...fixed, protocol: shown.protocol }
      return confirmForm(shown, version, before)
    },
    submit: async (fields, commit) => {
      if (fields.get('version') !== String(version)) return { html: confirmForm(shown, version, before, PRICE_CHANGED) }
      await daemonClient.requireUnlocked(wallet)
      const current = await describe(fixed)
      const isWorse = Object.entries(current.costs ?? {}).some(([name, [cost]]) => {
        const [accepted, tolerance] = shown.costs[name] ?? [0n, 0]
        return (cost - accepted) * 100n > (accepted < 0n ? -accepted : accepted) * BigInt(tolerance)
      })
      if (isWorse) {
        shown = current
        return { html: confirmForm(shown, ++version, before, PRICE_CHANGED) }
      }
      if (!commit()) return {}

      /** @type {Approval} */
      const approval = { at: new Date() }
      approvals.set(key, approval)
      const answer = await run(fixed).catch((error) => {
        approval.isUnclear = true
        throw new WdkCliError(
          `${error.message.replace(/\.?$/, '.')} It may still have gone through.`,
          error.code ?? ErrorCode.UNKNOWN_ERROR,
          'Tell the user, and check the balance or history before trying again.'
        )
      })
      approval.txHash = /** @type {{ txHash?: string }} */ (answer).txHash
      return {
        html: `<h1>${escapeHtml(shown.done)}</h1>${approval.txHash ? `<dl>${detail(['Transaction', approval.txHash])}</dl>` : ''}<p>You can close this tab.</p>`,
        answer
      }
    },
    keepAnswer: true,
    cancelledHtml: '<h1>Cancelled</h1><p>Nothing was done. You can close this tab.</p>',
    failedHtml: (error, isCommitted) =>
      `<h1>Something went wrong</h1><p>${escapeHtml(error.message)}${isCommitted ? '' : ' Nothing was done.'}</p>`,
    declined: new WdkCliError(
      before ? `The user declined to do it again. ${doneAt(before)}` : 'The user declined.',
      ErrorCode.USER_DECLINED,
      'Do not ask again unless the user tells you to.'
    ),
    unreachable: new WdkCliError(
      'Could not open a browser to ask the user. Nothing was done.',
      ErrorCode.USER_UNREACHABLE,
      'Ask the user to do it in a terminal with the wdk command.'
    )
  }, signal)

  if (reply.status === 'answered') {
    if (!reply.isLate) return reply.answer
    const answer = /** @type {any} */ (reply.answer)
    return { ...answer, note: `This is the result of an earlier request. ${doneAt(approvals.get(key))} Nothing new was done. To do it again, call ${tool} again.` }
  }
  const messages = {
    waiting: `The user has not answered yet. Ask them to finish on the page in their browser, then call ${tool} again with the same arguments.`,
    working: `The user approved, and it is being carried out. Call ${tool} again with the same arguments to get the result.`,
    expired: `The user did not answer in time, so nothing was done. If they still want it, call ${tool} again with the same arguments to ask them again.`
  }
  return { success: false, status: reply.status, message: messages[reply.status] }
}

/**
 * @param {Approval} approval - An earlier approval.
 * @returns {string} A sentence saying when it was and what came of it.
 */
function doneAt ({ at, txHash, isUnclear }) {
  return `Exactly this was approved at ${at.toLocaleString()}${txHash ? `, transaction ${txHash}` : ''}${isUnclear ? ', and it failed in a way that leaves open whether it went through' : ''}.`
}

/**
 * @param {unknown} fees - A swap or bridge quote's fees: `gas` and `bridge`, or a list of items.
 * @returns {Summary['costs']} The fees charged on top of the amounts. The others are already in the price.
 */
function feesOnTop (fees) {
  const items = Array.isArray(fees)
    ? fees.map((fee, i) => [`${i} ${fee?.type} ${fee?.token}`, fee?.included === true ? 0 : fee?.amount])
    : Object.entries(fees ?? {})
  return Object.fromEntries(items
    .filter(([, amount]) => /^\d+$/.test(String(amount)))
    .map(([name, amount]) => [name, [BigInt(amount), FEE_TOLERANCE]]))
}

/**
 * @param {string} [value] - A value that may be a hexadecimal address.
 * @returns {string | undefined} The value, with such an address in lower case: its capitals are only a checksum.
 */
function sameCase (value) {
  return /^0x/i.test(value ?? '') ? value.toLowerCase() : value
}

/**
 * @param {{ network: string, index: number, wallet?: string }} input - An action's parameters.
 * @returns {[string, string][]} The details that say which account acts.
 */
function account ({ network, index, wallet }) {
  return [
    ['Wallet', index ? `${wallet}, account ${index}` : wallet],
    ['Network', getNetworkConfig(network).displayName]
  ]
}

/**
 * @param {number} [value] - A value in dollars.
 * @returns {string} The value to add after an amount, or nothing when there is none.
 */
function usd (value) {
  return value ? ` (about $${value.toFixed(2)})` : ''
}

/**
 * @param {[label: string, value: unknown]} detail - A fact to check.
 * @returns {string} Its HTML. An address or hash gets a line of its own, to be easy to compare.
 */
function detail ([label, value]) {
  const isCode = /^\S{26,}$/.test(String(value))
  return `<dt>${escapeHtml(label)}</dt><dd${isCode ? ' class="code"' : ''}>${escapeHtml(value)}</dd>`
}

/**
 * @param {Summary} summary - What to show.
 * @param {number} version - Which amounts these are.
 * @param {Approval} [before] - When the user last approved the same thing.
 * @param {string} [change] - What changed since they last saw the page.
 * @returns {string} The form's HTML.
 */
function confirmForm ({ title, details, text, warning, button }, version, before, change) {
  const warnings = [change, before && `${doneAt(before)} Approving again does it a second time.`, warning].filter(Boolean)
  return `<h1>${escapeHtml(title)}</h1>
<p>An AI app connected to your WDK wallet is asking.</p>
${text === undefined ? '' : `<pre>\n${escapeHtml(text)}</pre>`}
<dl>${details.map(detail).join('')}</dl>
${warnings.map((w) => `<p class="warning">${escapeHtml(w)}</p>`).join('')}
<form method="post">
<input type="hidden" name="version" value="${version}">
<button>${escapeHtml(button)}</button>
<button name="action" value="cancel" class="secondary">Cancel</button>
</form>`
}

/**
 * Makes text safe to show on a page. Characters that are invisible or change the
 * reading direction are shown as codes, because they can make a text look like
 * it says something else.
 *
 * @param {unknown} value - The text.
 * @returns {string} The HTML.
 */
function escapeHtml (value) {
  return String(value)
    .replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`)
    .replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}
