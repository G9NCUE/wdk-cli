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

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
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
  return readFileSync(file, 'utf8')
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
  const submit = (passphrase) => fetch(url, {
    method: 'POST',
    headers: { Origin: new URL(url).origin },
    body: new URLSearchParams({ passphrase, minutes: '15' })
  }).then((res) => res.text())

  expect(await submit('not the passphrase')).toContain('Incorrect passphrase')
  expect(await submit(cli.passphrase)).toContain('Wallet unlocked')

  const result = await call
  expect(JSON.parse(result.content[0].text)).toEqual({ wallet: 'w1', unlocked: true, minutes: 15 })

  const { wallets } = await cli.json(['wallet', 'list'])
  expect(wallets).toEqual([expect.objectContaining({ name: 'w1', unlocked: true, ttlMs: 15 * 60_000 })])
  const address = await client.callTool({ name: 'get_address', arguments: { network: 'sepolia' } })
  expect(JSON.parse(address.content[0].text).address).toMatch(/^0x[0-9a-fA-F]{40}$/)
})
