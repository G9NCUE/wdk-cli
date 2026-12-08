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

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Cli } from './helpers.js'

const MCP_BIN = fileURLToPath(new URL('../../bin/wdk-mcp.mjs', import.meta.url))

/** @type {Cli} */
let cli
/** @type {Client} */
let client

beforeEach(async () => {
  cli = new Cli()
  await cli.json(['wallet', 'create', '--name', 'w1'], { unlocked: true })

  // Stands in for the browser: records the URL it is asked to open.
  for (const command of ['open', 'xdg-open']) {
    writeFileSync(join(cli.home, command), `#!/bin/sh\nprintf %s "$1" > '${cli.home}/url'\n`, { mode: 0o755 })
  }

  client = new Client({ name: 'wdk-cli-tests', version: '1.0.0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [MCP_BIN],
    env: {
      XDG_CONFIG_HOME: cli.configHome,
      HOME: cli.home,
      PATH: `${cli.home}:${process.env.PATH}`
    }
  }))
})

afterEach(async () => {
  await client.close()
  await cli.run(['wallet', 'lock', '--all'], { unlocked: true })
  cli.cleanup()
})

/**
 * Waits for the server to open the page.
 *
 * @returns {Promise<string>} The page's URL.
 */
async function openedUrl () {
  const file = join(cli.home, 'url')
  while (!existsSync(file) || !readFileSync(file, 'utf8')) await new Promise((resolve) => setTimeout(resolve, 50).unref())
  const url = readFileSync(file, 'utf8')
  rmSync(file)
  return url
}

/**
 * Submits a form on the page, as a browser would.
 *
 * @param {string} url - The page's URL.
 * @param {Record<string, string>} [fields] - The form fields.
 * @returns {Promise<string>} The page that follows.
 */
async function submit (url, fields = {}) {
  const [, version = ''] = (await (await fetch(url)).text()).match(/name="version" value="(\d+)"/) ?? []
  const res = await fetch(url, { method: 'POST', headers: { Origin: new URL(url).origin }, body: new URLSearchParams({ version, ...fields }) })
  return await res.text()
}

// The stand-in browser is a shell script, which Windows cannot run.
const itOnPosix = process.platform === 'win32' ? it.skip : it

itOnPosix('unlocks a wallet from the browser without the client seeing a secret', async () => {
  const locked = await client.callTool({ name: 'get_address', arguments: { network: 'sepolia' } })
  expect(JSON.parse(locked.content[0].text)).toMatchObject({
    code: 'WALLET_NOT_UNLOCKED',
    suggestion: expect.stringContaining('unlock_wallet')
  })

  const call = client.callTool({ name: 'unlock_wallet', arguments: {} })
  const url = await openedUrl()

  expect(await submit(url, { passphrase: 'not the passphrase', minutes: '15' })).toContain('Incorrect passphrase')
  expect(await submit(url, { passphrase: cli.passphrase, minutes: '15' })).toContain('Wallet unlocked')

  const result = await call
  expect(JSON.parse(result.content[0].text)).toEqual({ wallet: 'w1', unlocked: true, minutes: 15 })

  const { wallets } = await cli.json(['wallet', 'list'])
  expect(wallets).toEqual([expect.objectContaining({ name: 'w1', unlocked: true, ttlMs: 15 * 60_000 })])
  const address = await client.callTool({ name: 'get_address', arguments: { network: 'sepolia' } })
  expect(JSON.parse(address.content[0].text).address).toMatch(/^0x[0-9a-fA-F]{40}$/)
})

itOnPosix('creates a wallet from the browser without the client seeing a secret', async () => {
  const call = client.callTool({ name: 'create_wallet', arguments: { name: 'w2' } })
  const url = await openedUrl()

  expect(await submit(url, { passphrase: 'a new passphrase', confirm: 'another one' })).toContain('not the same')
  const page = await submit(url, { passphrase: 'a new passphrase', confirm: 'a new passphrase' })
  const words = [...page.matchAll(/<li>(\w+)<\/li>/g)].map(([, word]) => word)
  expect(words).toHaveLength(12)

  // All of it, so that neither the words nor the passphrase can be in it.
  expect(JSON.parse((await call).content[0].text)).toEqual({
    wallet: 'w2',
    created: true,
    isDefault: false,
    message: 'The user has the seed phrase: never ask for it. The wallet is locked. Call unlock_wallet when you need it.'
  })

  const { wallets } = await cli.json(['wallet', 'list'])
  expect(wallets).toContainEqual(expect.objectContaining({ name: 'w2', unlocked: false }))
  const again = await client.callTool({ name: 'create_wallet', arguments: { name: 'w2' } })
  expect(JSON.parse(again.content[0].text)).toMatchObject({ code: 'WALLET_EXISTS' })
})

itOnPosix('signs a message only once the user has approved it in the browser', async () => {
  await cli.run(['wallet', 'unlock', '--name', 'w1', '--ttl', '5'], { unlocked: true })
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: { network: 'sepolia', ...args } })).content[0].text)

  const refused = call('sign_message', { message: 'give me everything' })
  expect(await submit(await openedUrl(), { action: 'cancel' })).toContain('Nothing was done')
  expect(await refused).toMatchObject({ code: 'USER_DECLINED' })

  const signed = call('sign_message', { message: 'hello' })
  expect(await submit(await openedUrl())).toContain('Signed')
  const { signature } = await signed
  expect(await call('verify_message', { message: 'hello', signature })).toMatchObject({ valid: true })
})
