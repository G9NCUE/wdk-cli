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
const getBalance = jest.fn(async () => ({ balance: '0' }))
const previewSend = jest.fn(async () => ({ estimatedFee: '1' }))

jest.unstable_mockModule('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: function () { return serverSide } }))
jest.unstable_mockModule('../../../src/actions/balance.js', () => ({ getBalance, getAllBalances: jest.fn() }))
jest.unstable_mockModule('../../../src/actions/send.js', () => ({ previewSend, executeSend: jest.fn() }))

const { startMcpServer } = await import('../../../src/mcp/server.js')
const client = new Client({ name: 'wdk-cli-tests', version: '1.0.0' })

beforeAll(async () => {
  await startMcpServer()
  await client.connect(clientSide)
})

beforeEach(() => jest.clearAllMocks())

describe('a token written as "native"', () => {
  it.each(['native', 'Native'])('is the network\'s own coin for get_balance: %s', async (token) => {
    const result = await client.callTool({ name: 'get_balance', arguments: { network: 'sepolia', token } })

    expect(result.isError).toBeFalsy()
    expect(getBalance).toHaveBeenCalledWith(expect.objectContaining({ network: 'sepolia', token: undefined }))
  })

  it('is the network\'s own coin for send_token, amount included', async () => {
    const result = await client.callTool({ name: 'send_token', arguments: { network: 'sepolia', token: 'native', to: '0x2222222222222222222222222222222222222222', amount: '0.5' } })

    expect(result.isError).toBeFalsy()
    expect(previewSend).toHaveBeenCalledWith(expect.objectContaining({ token: undefined, amount: '500000000000000000' }))
  })

  it('leaves a token that is not registered an error', async () => {
    const result = await client.callTool({ name: 'get_balance', arguments: { network: 'sepolia', token: 'nativ' } })

    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'TOKEN_NOT_SUPPORTED' })
    expect(getBalance).not.toHaveBeenCalled()
  })
})
