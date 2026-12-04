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

import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Cli } from './helpers.js'

const MCP_BIN = fileURLToPath(new URL('../../bin/wdk-mcp.mjs', import.meta.url))

/** @type {Cli} */
let cli
/** @type {Client} */
let client

beforeAll(async () => {
  cli = new Cli()
  client = new Client({ name: 'wdk-cli-tests', version: '1.0.0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [MCP_BIN],
    env: { XDG_CONFIG_HOME: cli.configHome, HOME: cli.home }
  }))
})

afterAll(async () => {
  await client.close()
  cli.cleanup()
})

const tool = (name) => async ({ network, testnet }) => {
  const result = await client.callTool({ name, arguments: { network, testnet } })
  return JSON.parse(result.content[0].text)
}
const command = (name) => ({ network, testnet }) =>
  cli.json(['get', name, '--network', network, ...(testnet ? ['--testnet'] : [])])

describe.each([
  ['get_address tool', tool('get_address')],
  ['get_balance tool', tool('get_balance')],
  ['wdk get address', command('address')],
  ['wdk get balance', command('balance')]
])('%s', (_name, get) => {
  it('refuses the testnet flag with a mainnet and names the testnets', async () => {
    expect(await get({ network: 'ethereum', testnet: true })).toEqual({
      error: "'ethereum' is not a testnet.",
      code: 'INVALID_ARGUMENT',
      suggestion: expect.stringContaining(': bitcoin-testnet3, sepolia, ')
    })
  })

  it('reports a misspelled testnet as unsupported', async () => {
    expect(await get({ network: 'sepolai', testnet: true })).toMatchObject({ code: 'NETWORK_NOT_SUPPORTED' })
  })

  it.each([
    { network: 'sepolia', testnet: true },
    { network: 'ethereum' }
  ])('accepts %j', async (args) => {
    // There is no wallet here, so getting as far as looking for one is success.
    expect(await get(args)).toMatchObject({ code: 'MISSING_CONFIG' })
  })
})
