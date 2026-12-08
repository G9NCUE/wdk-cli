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

import { daemonClient } from '../daemon/client.js'
import { WdkCliError, ErrorCode } from '../errors/index.js'
import { configService } from '../services/config-service.js'
import { askUser, forgetAnswer } from './page.js'

/** Session lengths offered to the user, in minutes. Deliberately no unlimited option. */
const SESSION_MINUTES = [5, 15, 30, 60, 240]
/** How many wrong passphrases one page takes. Its link may have left this machine's browser, so it must not serve for guessing. */
const MAX_WRONG_PASSPHRASES = 5

/** @type {Promise<void> | undefined} */
let daemonStart

/**
 * @typedef {Object} UnlockResult
 * @property {string} wallet - The wallet name.
 * @property {boolean} unlocked - Whether the wallet is unlocked.
 * @property {number} [minutes] - The session length the user chose, when they just unlocked it.
 * @property {string} [message] - What to do next, while the user has not answered yet.
 */

/**
 * Asks the user to unlock a wallet on a page in their own browser. The passphrase
 * goes from that page to the daemon and is never part of the result.
 *
 * @param {string} [wallet] - The wallet name (defaults to the default wallet).
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @param {(url: string, message: string, closed: Promise<void>) => ReturnType<import('./page.js').ShowLink>} [sendLink] - Shows the user a link through the AI app. The page is of no use without the passphrase, so its link can go that way.
 * @returns {Promise<UnlockResult>} Whether the wallet is unlocked, or that the user has yet to answer.
 * @throws {WdkCliError} MISSING_CONFIG when no wallet is given and there is no default.
 * @throws {WdkCliError} KEY_NOT_FOUND when the wallet does not exist.
 * @throws {WdkCliError} USER_DECLINED when the user declines.
 * @throws {WdkCliError} WALLET_LOCKED when no browser could be opened to ask them.
 * @throws {WdkCliError} WRONG_PASSPHRASE when the page was given too many wrong ones.
 */
export async function requestUnlock (wallet, signal, sendLink) {
  const name = wallet || configService.getDefaultWallet()
  const key = `unlock ${name}`
  try {
    await daemonClient.requireUnlocked(name)
    forgetAnswer(key)
    return { wallet: name, unlocked: true }
  } catch (error) {
    if (error.code !== ErrorCode.WALLET_NOT_UNLOCKED) throw error
  }

  let wrong = 0
  const reply = await askUser({
    key,
    prepare: async () => unlockForm(name),
    submit: async (fields) => {
      const outcome = await unlock(name, fields)
      if (outcome.isWrong && ++wrong >= MAX_WRONG_PASSPHRASES) {
        throw new WdkCliError(
          `Too many wrong passphrases for '${name}'.`,
          ErrorCode.WRONG_PASSPHRASE,
          'Do not ask again unless the user tells you to.'
        )
      }
      return outcome
    },
    showLink: sendLink && ((url, closed) => sendLink(
      url,
      `Open this page to unlock your WDK wallet '${name}'. You type your passphrase there, and the AI app never sees it.`,
      closed
    )),
    undo: () => daemonClient.lockWallet(name),
    cancelledHtml: '<h1>Wallet not unlocked</h1><p>You can close this tab.</p>',
    failedHtml: (error) => `<h1>Wallet not unlocked</h1><p>${/** @type {WdkCliError} */ (error).code === ErrorCode.WRONG_PASSPHRASE ? 'Too many wrong passphrases.' : 'Something went wrong.'} The AI app has the details.</p>`,
    declined: new WdkCliError(
      `The user declined to unlock '${name}'.`,
      ErrorCode.USER_DECLINED,
      'Do not ask again unless the user tells you to.'
    ),
    unreachable: new WdkCliError(
      `Could not open a browser to unlock '${name}'.`,
      ErrorCode.WALLET_LOCKED,
      `Ask the user to run in a terminal: wdk wallet unlock --name ${name}`
    )
  }, signal)
  if (reply.status === 'answered') return { wallet: name, unlocked: true, minutes: reply.answer }
  return {
    wallet: name,
    unlocked: false,
    message: reply.status === 'expired'
      ? 'The user did not answer, so the page has closed. If they still want to unlock the wallet, call unlock_wallet again to open a new one.'
      : `The user has not answered yet. Ask them to finish on the page in their browser, which their AI app may first ask them to open, then call unlock_wallet again. If they closed the page, they can run in a terminal: wdk wallet unlock --name ${name}`
  }
}

/**
 * Unlocks a wallet with what the user typed on the page.
 *
 * @param {string} wallet - The wallet name.
 * @param {URLSearchParams} fields - The submitted form.
 * @returns {Promise<{ html: string, status?: number, answer?: number, isWrong?: boolean }>} The session length in minutes, or the form again.
 */
async function unlock (wallet, fields) {
  const minutes = Number(fields.get('minutes'))
  if (!SESSION_MINUTES.includes(minutes)) return { status: 400, html: unlockForm(wallet, 'Choose a session length.') }
  try {
    await startDaemon()
    await daemonClient.unlockWallet(wallet, fields.get('passphrase'), minutes)
  } catch (error) {
    if (error.code !== ErrorCode.WRONG_PASSPHRASE) throw error
    return { html: unlockForm(wallet, 'Incorrect passphrase. Try again.', minutes), isWrong: true }
  }
  return {
    html: `<h1>Wallet unlocked</h1><p><strong>${wallet}</strong> locks again in ${duration(minutes)}. You can close this tab.</p>`,
    answer: minutes
  }
}

/**
 * Starts the daemon if needed. Pages for two wallets can be submitted at once, and
 * must share one start, or each spawns a daemon and one is left out of reach.
 *
 * @returns {Promise<void>}
 */
function startDaemon () {
  daemonStart ??= daemonClient.ensureRunning().finally(() => { daemonStart = undefined })
  return daemonStart
}

/**
 * @param {number} minutes - A session length in minutes.
 * @returns {string} The length in words, e.g. `30 minutes` or `4 hours`.
 */
function duration (minutes) {
  if (minutes < 60) return `${minutes} minutes`
  return minutes === 60 ? '1 hour' : `${minutes / 60} hours`
}

/**
 * @param {string} wallet - The wallet name. Safe to embed: names are limited to letters, digits, `-` and `_`.
 * @param {string} [error] - What was wrong with the previous submission.
 * @param {number} [minutes] - The session length to preselect (defaults to the shortest).
 * @returns {string} The form's HTML.
 */
function unlockForm (wallet, error, minutes) {
  const options = SESSION_MINUTES
    .map((m) => `<option value="${m}"${m === minutes ? ' selected' : ''}>${duration(m)}</option>`)
    .join('')
  return `<h1>Unlock wallet?</h1>
<p>An AI app is asking to unlock your WDK wallet <strong>${wallet}</strong>. ${process.env.WDK_MCP_CONFIRM === 'off' ? 'Until the wallet locks again, the app can send funds and sign with it without asking you.' : 'You will be asked again before it sends or signs anything.'}</p>
<form method="post">
${error ? `<p id="error">${error}</p>` : ''}
<label for="passphrase">Passphrase</label>
<input id="passphrase" name="passphrase" type="password" autocomplete="off" autofocus aria-describedby="error hint">
<p id="hint">The AI app never sees it.</p>
<label for="minutes">Lock again after</label>
<select id="minutes" name="minutes">${options}</select>
<button>Unlock</button>
<button name="action" value="cancel" class="secondary">Cancel</button>
</form>`
}
