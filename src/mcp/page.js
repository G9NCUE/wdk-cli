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
import { WdkCliError, ErrorCode } from '../errors/index.js'
import { LOGO } from './logo.js'

const HOST = '127.0.0.1'
/** How long a page waits for the user. */
export const PAGE_TIMEOUT_MS = 3 * 60 * 1000
/** How long one tool call waits for the user. MCP clients commonly drop a call after 60 seconds. */
const CALL_WAIT_MS = 45 * 1000
/** How long an answer is kept for the next call, when no call was waiting for it. */
const ANSWER_KEPT_MS = 60 * 60 * 1000

const CLOSED = { status: 410, html: '<h1>This page has closed</h1><p>Nothing was done. Ask the AI app to try again.</p>' }

/** @type {Partial<Record<NodeJS.Platform, string[]>>} */
const BROWSER_COMMANDS = {
  darwin: ['open'],
  win32: ['rundll32', 'url.dll,FileProtocolHandler']
}

/**
 * Something to ask the user on a page in their browser.
 *
 * @template T
 * @typedef {Object} Question
 * @property {string} key - Identifies the question: a call with the same key while the page is open waits for the same answer.
 * @property {() => Promise<string>} prepare - Returns the page's HTML. Runs once, before the page opens.
 * @property {(fields: URLSearchParams, commit: () => boolean) => Promise<{ html?: string, status?: number, answer?: T }>} submit - Handles the form. Without an answer, the HTML is the form again. Before doing something that cannot be undone, it calls `commit` and stops if that returns false: the user has cancelled.
 * @property {() => Promise<void>} [undo] - Reverts a submission that finished after the user had cancelled.
 * @property {boolean} [keepAnswer] - Whether an answer that no call was waiting for is kept for the next one.
 * @property {string} cancelledHtml - Shown once the user has cancelled.
 * @property {(error: Error, isCommitted: boolean) => string} failedHtml - Shown when submitting failed for good.
 * @property {string} declined - What to report when the user cancels.
 * @property {Error} unreachable - Reported when no browser could be opened.
 * @property {ShowLink} [showLink] - Hands the page's link to the user some other way than opening their browser from here, which is then only what is done when this cannot. Only for a page whose link is no use without something the user alone knows.
 */

/**
 * @callback ShowLink
 * @param {string} url - The page's address.
 * @param {Promise<void>} closed - Settles once the page has closed.
 * @returns {Promise<'shown' | 'declined' | 'dismissed' | 'unavailable'>} Whether the user agreed to open it, refused, looked away, or could not be shown it at all.
 */

/**
 * @template T
 * @typedef {{ status: 'answered', answer: T, isLate?: boolean } | { status: 'waiting' | 'working' | 'expired' }} Reply
 */

/**
 * A page open in the user's browser. `running` is set while a submission is being
 * carried out, `isCommitted` once that can no longer be stopped.
 *
 * @typedef {{ result?: Promise<any>, running?: Promise<{ status: number, html: string }>, isCommitted?: boolean }} Page
 */

/**
 * The open pages, by question key.
 *
 * @type {Map<string, Page>}
 */
const pages = new Map()

/**
 * How a page ended when no call was waiting to hear it, by question key.
 *
 * @type {Map<string, { answer?: any, error?: Error }>}
 */
const unreported = new Map()

/**
 * Asks the user something on a one-time page in their own browser, and waits for
 * them a while. What they type there stays between the browser and this
 * process, and so does the page's address unless the question hands it out.
 *
 * @template T
 * @param {Question<T>} question - What to ask.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call, which then no longer counts as having heard the outcome.
 * @returns {Promise<Reply<T>>} The answer, or why there is none yet: the user has not answered (`waiting`), their answer is being carried out (`working`), or the page closed without one (`expired`). `isLate` marks an answer to an earlier call.
 * @throws {Error} USER_DECLINED with the question's `declined` message, its `unreachable` error, or whatever preparing or submitting it threw.
 */
export async function askUser (question, signal) {
  const { key } = question
  let page = pages.get(key)
  if (!page) {
    const missed = unreported.get(key)
    if (missed) {
      unreported.delete(key)
      if (missed.error) {
        const { message, code, suggestion } = /** @type {WdkCliError} */ (missed.error)
        throw new WdkCliError(`${message} That is how an earlier request ended. Call again to ask the user now.`, code, suggestion)
      }
      return { status: 'answered', answer: missed.answer, isLate: true }
    }
    page = {}
    page.result = servePage(question, page).finally(() => pages.delete(key))
    pages.set(key, page)
    page.result.then(
      (answer) => { if (question.keepAnswer && answer !== undefined) keep(key, { answer }, ANSWER_KEPT_MS) },
      (error) => keep(key, { error }, page.isCommitted ? ANSWER_KEPT_MS : PAGE_TIMEOUT_MS)
    )
  }

  const reported = () => { if (!signal?.aborted) unreported.delete(key) }
  const waited = new Promise((resolve) => { setTimeout(resolve, CALL_WAIT_MS).unref() })
  const answer = await Promise.race([page.result, waited]).catch((error) => {
    reported()
    throw error
  })
  if (answer !== undefined) {
    reported()
    return { status: 'answered', answer }
  }
  if (!pages.has(key)) return { status: 'expired' }
  return { status: page.running ? 'working' : 'waiting' }
}

/**
 * Forgets how a question ended, for when that no longer matters.
 *
 * @param {string} key - The question key.
 * @returns {void}
 */
export function forgetAnswer (key) {
  unreported.delete(key)
}

/**
 * @param {string} key - The question key.
 * @param {{ answer?: unknown, error?: Error }} outcome - How the page ended.
 * @param {number} ms - How long to keep it for the next call.
 * @returns {void}
 */
function keep (key, outcome, ms) {
  unreported.set(key, outcome)
  setTimeout(() => { if (unreported.get(key) === outcome) unreported.delete(key) }, ms).unref()
}

/**
 * Serves a question on a random local port and opens it in the browser.
 *
 * @template T
 * @param {Question<T>} question - What to ask.
 * @param {Page} page - The page's state, kept up to date here.
 * @returns {Promise<T | undefined>} The answer, or undefined if the user never gave one.
 */
async function servePage (question, page) {
  let body = await question.prepare()
  const path = `/${randomBytes(32).toString('base64url')}`
  const server = createServer()
  let origin
  let isSeen = false
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  /** @type {{ status: number, html: string } | undefined} */
  let ending

  /** @type {Promise<T | undefined>} */
  const result = new Promise((resolve, reject) => {
    /** Gives the user the full time from now. */
    function restartTimer () {
      clearTimeout(timer)
      const current = timer = setTimeout(async () => {
        await page.running
        if (timer === current) resolve(undefined)
      }, PAGE_TIMEOUT_MS)
      current.unref()
    }

    /** @returns {boolean} False when the user has cancelled, so it must not go ahead. */
    function commit () {
      if (ending) return false
      page.isCommitted = true
      return true
    }

    /** Ends the page on the user's refusal. Too late once committed: the page then shows how it ends. */
    function decline () {
      if (ending || page.isCommitted) return
      ending = { status: 200, html: question.cancelledHtml }
      reject(new WdkCliError(question.declined, ErrorCode.USER_DECLINED, 'Do not ask again unless the user tells you to.'))
    }

    /** @param {URLSearchParams} fields */
    async function submit (fields) {
      try {
        const { html, status = 200, answer } = await question.submit(fields, commit)
        // The user cancelled while it ran.
        if (ending) {
          await question.undo?.()
          return ending
        }
        if (answer === undefined) {
          body = html
          restartTimer()
          return { status, html }
        }
        ending = { status, html }
        resolve(answer)
      } catch (error) {
        ending ??= { status: 500, html: question.failedHtml(error, !!page.isCommitted) }
        reject(error)
      } finally {
        page.running = undefined
      }
      return ending
    }

    server.on('error', reject)
    server.on('request', async (req, res) => {
      // Other websites cannot guess the path. Host and Origin are a second line
      // against one that points its own domain here or submits the form itself.
      if (`http://${req.headers.host}` !== origin || req.url !== path) {
        return reply(res, 404, '<h1>Page not found</h1>')
      }
      isSeen = true
      if (req.method !== 'POST') return reply(res, 200, body)
      if (req.headers.origin !== origin) return reply(res, 403, '<h1>Request refused</h1>')

      const form = await text(req).catch(() => null)
      // Cut off on the way, so what the user meant is not known.
      if (form === null) return
      const fields = new URLSearchParams(form)
      if (fields.get('action') === 'cancel') {
        decline()
      } else {
        // One at a time: a form sent twice finds the page ended by the first.
        while (page.running) await page.running
        if (!ending) page.running = submit(fields)
      }
      const { status, html } = ending ?? await page.running
      reply(res, status, html)
    })

    server.listen(0, HOST, () => {
      origin = `http://${HOST}:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
      // The command can also end with an error later, such as when the browser closes.
      const open = () => openBrowser(origin + path, () => { if (!isSeen) reject(question.unreachable) })
      if (!question.showLink) return open()
      question.showLink(origin + path, closed).then((outcome) => {
        // The page may have closed while the user was being asked.
        if (ending) return
        if (outcome === 'unavailable') open()
        else if (outcome === 'declined') decline()
        else if (outcome === 'dismissed') resolve(undefined)
        // The time they took to agree was not time spent on the page.
        else restartTimer()
      }, reject)
    })
    restartTimer()
    // Nothing here may keep the process alive once the MCP client is gone.
    server.unref()
  })

  const closed = result.then(() => {}, () => {})
  return result.finally(() => {
    // A form can still be on its way. It must not be carried out any more.
    ending ??= CLOSED
    server.close()
  })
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
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .5rem 1rem; margin: 1.25rem 0 0 }
dt { color: var(--secondary) }
dd { margin: 0; font-weight: 600 }
dd.code { grid-column: 1 / -1; font: .875rem/1.5 "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace }
pre { margin: 1.25rem 0 0; padding: .75rem; border: 1px solid var(--border); border-radius: .25rem; background: var(--field); font: .875rem/1.5 "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace; white-space: pre-wrap }
.seed { display: grid; grid-template-columns: repeat(3, 1fr); gap: .5rem; margin: 1.25rem 0 0; padding: 0; list-style-position: inside; font: .875rem/1.5 "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace }
.seed li { padding: .375rem .5rem; border: 1px solid var(--border); border-radius: .25rem; background: var(--field) }
.seed li::marker { color: var(--secondary) }
#hint { margin: .25rem 0 0; font-size: .875rem }
#error, .warning { margin-top: 1.25rem; padding: .625rem .75rem; border: 1px solid; border-radius: .25rem; color: var(--error) }
</style>
</head>
<body>${LOGO}<main>${body}</main></body>
</html>`)
}
