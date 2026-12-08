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

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { LOGO } from './logo.js'
import { daemonClient } from '../daemon/client.js'
import { WdkCliError, ErrorCode } from '../errors/index.js'
import { configService } from '../services/config-service.js'

const HOST = '127.0.0.1'
/** How long the page accepts a passphrase. */
const PAGE_TIMEOUT_MS = 3 * 60 * 1000
/** How long one tool call waits for the user. MCP clients commonly drop a call after 60 seconds. */
const CALL_WAIT_MS = 45 * 1000
/** Session lengths offered to the user, in minutes. Deliberately no unlimited option. */
const SESSION_MINUTES = [5, 15, 30, 60, 240]

const NOT_UNLOCKED = '<h1>Wallet not unlocked</h1><p>You can close this tab.</p>'

/** @type {Partial<Record<NodeJS.Platform, string[]>>} */
const BROWSER_COMMANDS = {
  darwin: ['open'],
  win32: ['rundll32', 'url.dll,FileProtocolHandler']
}

/**
 * @typedef {Object} UnlockResult
 * @property {string} wallet - The wallet name.
 * @property {boolean} unlocked - Whether the wallet is unlocked.
 * @property {number} [minutes] - The session length the user chose, when they just unlocked it.
 * @property {string} [message] - What to do next, while the user has not answered yet.
 */

/**
 * The pages open in the user's browser, by wallet name.
 *
 * @type {Map<string, Promise<number | undefined>>}
 */
const pages = new Map()

/**
 * Why a page ended without unlocking the wallet, by wallet name, when no call
 * was waiting to hear it. Kept for the next call, for at most `PAGE_TIMEOUT_MS`.
 *
 * @type {Map<string, Error>}
 */
const unreported = new Map()

/** @type {Promise<void> | undefined} */
let daemonStart

/**
 * Asks the user to unlock a wallet on a page in their own browser. The page's
 * address and the passphrase stay between the browser, this process and the
 * daemon: neither is ever part of the result.
 *
 * @param {string} [wallet] - The wallet name (defaults to the default wallet).
 * @returns {Promise<UnlockResult>} Whether the wallet is unlocked, or that the user has yet to answer.
 * @throws {WdkCliError} MISSING_CONFIG when no wallet is given and there is no default.
 * @throws {WdkCliError} KEY_NOT_FOUND when the wallet does not exist.
 * @throws {WdkCliError} USER_DECLINED when the user declines.
 * @throws {WdkCliError} WALLET_LOCKED when no browser could be opened to ask them.
 */
export async function requestUnlock (wallet) {
  const name = wallet || configService.getDefaultWallet()
  try {
    await daemonClient.requireUnlocked(name)
    unreported.delete(name)
    return { wallet: name, unlocked: true }
  } catch (error) {
    if (error.code !== ErrorCode.WALLET_NOT_UNLOCKED) throw error
  }

  let page = pages.get(name)
  if (!page) {
    const error = unreported.get(name)
    if (error) {
      unreported.delete(name)
      throw error
    }
    page = servePage(name).finally(() => pages.delete(name))
    pages.set(name, page)
    page.catch((error) => {
      unreported.set(name, error)
      setTimeout(() => unreported.delete(name), PAGE_TIMEOUT_MS).unref()
    })
  }

  const waited = new Promise((resolve) => { setTimeout(resolve, CALL_WAIT_MS).unref() })
  const minutes = await Promise.race([page, waited]).catch((error) => {
    unreported.delete(name)
    throw error
  })
  if (minutes) return { wallet: name, unlocked: true, minutes }
  return {
    wallet: name,
    unlocked: false,
    message: pages.has(name)
      ? `The user has not answered yet. Ask them to finish on the page in their browser, then call unlock_wallet again. If they closed the page, they can run in a terminal: wdk wallet unlock --name ${name}`
      : 'The user did not answer in time, so the page has closed. If they still want to unlock the wallet, call unlock_wallet again to open a new one.'
  }
}

/**
 * Serves the unlock page on a random local port and opens it in the browser.
 *
 * @param {string} wallet - The wallet name.
 * @returns {Promise<number | undefined>} The session length in minutes once the user has unlocked the wallet, or undefined if they never answered.
 */
function servePage (wallet) {
  const path = `/${randomBytes(32).toString('base64url')}`
  const server = createServer()
  let origin
  let cancelled = false

  /** @type {Promise<number | undefined>} */
  const answer = new Promise((resolve, reject) => {
    server.on('error', reject)
    server.on('request', async (req, res) => {
      try {
        // Other websites cannot guess the path. Host and Origin are a second line
        // against one that points its own domain here or submits the form itself.
        if (`http://${req.headers.host}` !== origin || req.url !== path) {
          return reply(res, 404, '<h1>Page not found</h1>')
        }
        if (req.method !== 'POST') return reply(res, 200, unlockForm(wallet))
        if (req.headers.origin !== origin) return reply(res, 403, '<h1>Request refused</h1>')

        const form = new URLSearchParams(await text(req))
        if (form.get('action') === 'cancel') {
          cancelled = true
          reply(res, 200, NOT_UNLOCKED)
          return reject(new WdkCliError(
            `The user declined to unlock '${wallet}'.`,
            ErrorCode.USER_DECLINED,
            'Do not ask again unless the user tells you to.'
          ))
        }

        const minutes = Number(form.get('minutes'))
        if (!SESSION_MINUTES.includes(minutes)) return reply(res, 400, unlockForm(wallet, 'Choose a session length.'))

        try {
          await startDaemon()
          await daemonClient.unlockWallet(wallet, form.get('passphrase'), minutes)
        } catch (error) {
          if (error.code !== ErrorCode.WRONG_PASSPHRASE) throw error
          return reply(res, 200, unlockForm(wallet, 'Incorrect passphrase. Try again.', minutes))
        }
        // Cancelled while unlocking: the user does not expect an open wallet.
        if (cancelled) {
          await daemonClient.lockWallet(wallet)
          return reply(res, 200, NOT_UNLOCKED)
        }
        reply(res, 200, `<h1>Wallet unlocked</h1><p><strong>${wallet}</strong> locks again in ${duration(minutes)}. You can close this tab.</p>`)
        resolve(minutes)
      } catch (error) {
        reply(res, 500, '<h1>Wallet not unlocked</h1><p>Something went wrong. The AI app has the details.</p>')
        reject(error)
      }
    })

    server.listen(0, HOST, () => {
      origin = `http://${HOST}:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
      openBrowser(origin + path, () => reject(new WdkCliError(
        `Could not open a browser to unlock '${wallet}'.`,
        ErrorCode.WALLET_LOCKED,
        `Ask the user to run in a terminal: wdk wallet unlock --name ${wallet}`
      )))
    })
    setTimeout(() => resolve(undefined), PAGE_TIMEOUT_MS).unref()
    // Nothing here may keep the process alive once the MCP client is gone.
    server.unref()
  })

  return answer.finally(() => server.close())
}

/**
 * Starts the daemon if needed. Two submissions at once must share one start, or
 * each spawns a daemon and one of them is left running out of reach.
 *
 * @returns {Promise<void>}
 */
function startDaemon () {
  daemonStart ??= daemonClient.ensureRunning().finally(() => { daemonStart = undefined })
  return daemonStart
}

/**
 * Opens a URL in the user's default browser.
 *
 * @param {string} url - The URL to open.
 * @param {() => void} onError - Called when the browser could not be opened.
 * @returns {void}
 */
function openBrowser (url, onError) {
  const [command, ...args] = BROWSER_COMMANDS[process.platform] ?? ['xdg-open']
  const child = spawn(command, [...args, url], { stdio: 'ignore', detached: true })
  child.on('error', onError)
  child.on('exit', (code) => { if (code) onError() })
  child.unref()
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
<p>An AI app is asking to unlock your WDK wallet <strong>${wallet}</strong>. Until the wallet locks again, the app can send funds and sign with it.</p>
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

/**
 * Sends an HTML page.
 *
 * @param {import('node:http').ServerResponse} res - The response to write.
 * @param {number} status - The HTTP status code.
 * @param {string} body - The HTML inside `<main>`.
 * @returns {void}
 */
function reply (res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    Connection: 'close'
  })
  res.end(`<!doctype html>
<html lang="en">
<head>
<title>WDK wallet</title>
<style>
:root {
  color-scheme: light dark;
  --bg: hsl(40 12% 5%);
  --surface: hsl(30 8% 9%);
  --field: hsl(24 7% 14%);
  --border: hsl(24 7% 18%);
  --text: #fff;
  --secondary: hsl(37 10% 65%);
  --logo-text: #F2F1EF;
  --accent: hsl(18 100% 50%);
  --error: hsl(0 100% 64%);
  font: 16px/1.5 Inter, system-ui, sans-serif;
  background: var(--bg);
  color: var(--text);
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: hsl(40 11% 94%);
    --surface: #fff;
    --field: #fff;
    --border: hsl(40 10% 82%);
    --text: hsl(0 0% 9%);
    --secondary: hsl(37 8% 33%);
    --logo-text: #171717;
    --error: hsl(0 75% 40%);
  }
}
body { max-width: 26rem; margin: 10vh auto 0; padding: 0 1.25rem 2rem }
.logo { display: block; height: 2.5rem; margin: 0 0 1.5rem 1.5rem }
.logo .tether { fill: var(--logo-text) }
main { overflow-wrap: anywhere; padding: 1.5rem; border: 1px solid var(--border); border-radius: .5rem; background: var(--surface) }
h1 { margin: 0; font-size: 1.5rem; font-weight: 600; line-height: 1.25 }
p { color: var(--secondary) }
p strong { color: var(--text) }
p:last-child { margin-bottom: 0 }
label { display: block; margin-top: 1.25rem; font-size: .875rem; font-weight: 600 }
input, select, button { box-sizing: border-box; width: 100%; margin-top: .375rem; padding: .625rem .75rem; border-radius: .25rem; font: inherit }
input, select { border: 1px solid var(--border); background: var(--field); color: var(--text) }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
button { margin-top: 1.5rem; border: 1px solid var(--accent); background: var(--accent); color: #fff; font-size: .875rem; font-weight: 600; cursor: pointer }
button:hover { border-color: hsl(18 100% 45%); background: hsl(18 100% 45%) }
button.secondary { margin-top: .625rem; border-color: var(--border); background: none; color: var(--text) }
button.secondary:hover { border-color: var(--secondary); background: none }
#hint { margin: .25rem 0 0; font-size: .875rem }
#error { margin-top: 1.25rem; padding: .625rem .75rem; border: 1px solid; border-radius: .25rem; color: var(--error) }
</style>
</head>
<body>${LOGO}<main>${body}</main></body>
</html>`)
}
