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

import { validateWalletName } from '../config/constants.js'
import { WdkCliError, ErrorCode } from '../errors/index.js'
import { WalletKeyring } from '../security/keyring.js'
import { configService } from '../services/config-service.js'
import { KeyService } from '../services/key-service.js'
import { askUser } from './page.js'

/** The shortest passphrase the page takes. A wallet made here is one an AI app will ask to unlock, on a page that takes several guesses. */
const MIN_PASSPHRASE_LENGTH = 8

/**
 * @typedef {Object} CreateResult
 * @property {string} wallet - The wallet name.
 * @property {boolean} created - Whether the wallet now exists.
 * @property {boolean} [isDefault] - Whether it became the default wallet, being the first.
 * @property {string} message - What to do next.
 */

/**
 * Asks the user to create a wallet on a page in their own browser. They choose
 * the passphrase there and are shown the seed phrase there: neither is ever
 * part of the result. The page's link stays with the browser, because whoever
 * opens it owns the wallet.
 *
 * @param {string} name - The name for the new wallet.
 * @param {AbortSignal} [signal] - Aborted when the client gives up on the call.
 * @returns {Promise<CreateResult>} Whether the wallet was created, or that the user has yet to answer.
 * @throws {WdkCliError} INVALID_ARGUMENT when the name is not a valid wallet name.
 * @throws {WdkCliError} WALLET_EXISTS when a wallet has that name already.
 * @throws {WdkCliError} USER_DECLINED when the user declines.
 * @throws {WdkCliError} USER_UNREACHABLE when no browser could be opened to ask them.
 */
export async function requestCreate (name, signal) {
  validateWalletName(name)
  const keys = new KeyService(new WalletKeyring())
  const requireNew = async () => {
    if (!await keys.hasKey(name)) return
    throw new WdkCliError(
      `Wallet '${name}' already exists.`,
      ErrorCode.WALLET_EXISTS,
      'Choose another name, or call unlock_wallet to use this one.'
    )
  }

  // Only for the user's information, so a folder that cannot be read must not stop them. Folders made
  // by hand can have any name, and only real wallet names are safe to embed.
  const existing = (await keys.list().catch(() => [])).filter((wallet) => /^[\w-]+$/.test(wallet))
  const reply = await askUser({
    key: `create ${name}`,
    prepare: async () => {
      await requireNew()
      return createForm(name, existing)
    },
    submit: async (fields, commit) => {
      const passphrase = fields.get('passphrase') ?? ''
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        return { html: createForm(name, existing, `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`) }
      }
      if (passphrase !== fields.get('confirm')) return { html: createForm(name, existing, 'The two passphrases are not the same.') }
      await requireNew()
      if (!commit()) return {}

      const seedPhrase = keys.generate()
      await keys.store(seedPhrase, passphrase, name)
      // The wallet exists from here on, so nothing may keep its seed phrase from the user.
      let isDefault = false
      try {
        if (!configService.getDefaultWallet()) {
          configService.setDefaultWallet(name)
          isDefault = true
        }
      } catch {}
      return { html: createdPage(name, seedPhrase), answer: isDefault }
    },
    keepAnswer: true,
    cancelledHtml: '<h1>Wallet not created</h1><p>You can close this tab.</p>',
    failedHtml: (_error, isCommitted) => `<h1>Something went wrong</h1><p>${isCommitted ? 'The wallet may or may not have been created.' : 'No wallet was created.'} The AI app has the details.</p>`,
    declined: `The user declined to create '${name}'.`,
    unreachable: new WdkCliError(
      `Could not open a browser to create '${name}'.`,
      ErrorCode.USER_UNREACHABLE,
      `Ask the user to run in a terminal: wdk wallet create --name ${name}`
    )
  }, signal)

  if (reply.status === 'answered') {
    // An answer kept from an earlier call says nothing of a wallet deleted since.
    if (reply.isLate && !await keys.hasKey(name)) return requestCreate(name, signal)
    return {
      wallet: name,
      created: true,
      isDefault: reply.answer,
      message: `The seed phrase was shown to the user on the page: never ask for it. If they did not write it down, they can run in a terminal: wdk wallet export --name ${name}. The wallet is locked. Call unlock_wallet when you need it.`
    }
  }
  return {
    wallet: name,
    created: false,
    message: reply.status === 'expired'
      ? 'The user did not answer, so the page has closed and no wallet was created. If they still want one, call create_wallet again.'
      : `The user has not finished yet. Ask them to finish on the page in their browser, then call create_wallet again with the same name. If they closed the page, they can run in a terminal: wdk wallet create --name ${name}`
  }
}

/**
 * @param {string} wallet - The wallet name. Safe to embed: names are limited to letters, digits, `-` and `_`.
 * @param {string[]} existing - The names of the wallets there are already, limited to the same characters.
 * @param {string} [error] - What was wrong with the previous submission.
 * @returns {string} The form's HTML.
 */
function createForm (wallet, existing, error) {
  return `<h1>Create wallet?</h1>
<p>An AI app is asking to create a new WDK wallet named <strong>${wallet}</strong>. Choose the passphrase that will unlock it.</p>
${existing.length ? `<p>You already have ${existing.map((name) => `<strong>${name}</strong>`).join(', ')}. This adds another wallet, with its own seed phrase.</p>` : ''}
<form method="post">
${error ? `<p id="error">${error}</p>` : ''}
<label for="passphrase">Passphrase</label>
<input id="passphrase" name="passphrase" type="password" autocomplete="new-password" autofocus aria-describedby="error hint">
<p id="hint">At least ${MIN_PASSPHRASE_LENGTH} characters. The AI app never sees it.</p>
<label for="confirm">Passphrase again</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password">
<button>Create wallet</button>
<button name="action" value="cancel" class="secondary">Cancel</button>
</form>`
}

/**
 * @param {string} wallet - The wallet name.
 * @param {string} seedPhrase - The new wallet's seed phrase: BIP-39 words, safe to embed.
 * @returns {string} The page that shows the seed phrase, once.
 */
function createdPage (wallet, seedPhrase) {
  const words = seedPhrase.split(' ')
  return `<h1>Wallet created</h1>
<p>Write these ${words.length} words down, in order, and keep them somewhere safe and offline. They are the seed phrase of <strong>${wallet}</strong>: the only way to get your funds back if you lose this computer or the passphrase.</p>
<ol class="seed">${words.map((word) => `<li>${word}</li>`).join('')}</ol>
<p class="warning">Anyone who has these words can take your funds. Nobody from WDK or Tether, and no AI app, will ever need them.</p>
<p>The AI app has not seen them. This page does not show them again: later, use <code>wdk wallet export --name ${wallet}</code> in a terminal. You can close this tab when you are done.</p>`
}
