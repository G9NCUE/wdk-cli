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
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
const asked = async () => ({ success: false, status: 'waiting' })

jest.unstable_mockModule('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: function () { return serverSide } }))
jest.unstable_mockModule('../../../src/mcp/confirm-page.js', () => ({
  confirmSend: asked, confirmSwap: asked, confirmMessage: asked, confirmMethod: asked
}))

const { startMcpServer } = await import('../../../src/mcp/server.js')
const client = new Client({ name: 'wdk-cli-tests', version: '1.0.0' })

beforeAll(async () => {
  await startMcpServer()
  await client.connect(clientSide)
})

it.each([
  ['send_token', { to: '0x2222222222222222222222222222222222222222', amount: '1', dryRun: false }],
  ['swap_token', { fromToken: 'usdt', toToken: 'eth', amountIn: '1', dryRun: false }],
  ['bridge_token', { token: 'usdt', toNetwork: 'arbitrum', amount: '1', dryRun: false }],
  ['sign_message', { message: 'hello' }],
  ['call_method', { name: 'approve' }]
])('%s asks the user', async (name, args) => {
  const result = await client.callTool({ name, arguments: { network: 'ethereum', ...args } })
  expect(JSON.parse(result.content[0].text)).toEqual({ success: false, status: 'waiting' })
})
