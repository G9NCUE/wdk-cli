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

const { startMcpServer, sendLink } = await import('../../../src/mcp/server.js')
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

describe('sendLink', () => {
  const URL = 'http://127.0.0.1:1234/page'

  /**
   * @param {Record<string, unknown>} [elicitation] - What the app says it can show.
   * @param {() => Promise<{ action: string }>} [answer] - How the app answers.
   * @returns {any} A stand-in for the MCP server.
   */
  function appThat (elicitation, answer = async () => ({ action: 'accept' })) {
    const done = jest.fn(async () => {})
    return {
      done,
      getClientCapabilities: () => ({ elicitation }),
      elicitInput: jest.fn(answer),
      createElicitationCompletionNotifier: jest.fn(() => done)
    }
  }

  it.each([
    ['cannot ask the user anything', undefined],
    ['can only show a form', { form: {} }]
  ])('sends nothing to an app that %s', async (_case, elicitation) => {
    const app = appThat(elicitation)

    await expect(sendLink(app, URL, 'Open it', Promise.resolve())).resolves.toBe('unavailable')
    expect(app.elicitInput).not.toHaveBeenCalled()
  })

  it('sends the link and what it is for, and says when the page has closed', async () => {
    const app = appThat({ url: {} })
    let close
    const closed = new Promise((resolve) => { close = resolve })

    await expect(sendLink(app, URL, 'Open it', closed)).resolves.toBe('shown')

    const [params] = app.elicitInput.mock.calls[0]
    expect(params).toEqual({ mode: 'url', url: URL, message: 'Open it', elicitationId: expect.any(String) })
    expect(app.createElicitationCompletionNotifier).toHaveBeenCalledWith(params.elicitationId)
    expect(app.done).not.toHaveBeenCalled()
    close()
    await closed
    await new Promise(setImmediate)
    expect(app.done).toHaveBeenCalled()
  })

  it.each([
    ['decline', 'declined'],
    ['cancel', 'dismissed']
  ])('reports a user who answers %s as %s', async (action, outcome) => {
    const app = appThat({ url: {} }, async () => ({ action }))

    await expect(sendLink(app, URL, 'Open it', Promise.resolve())).resolves.toBe(outcome)
    expect(app.createElicitationCompletionNotifier).not.toHaveBeenCalled()
  })

  it('takes an app that fails after it was asked for a user who is not there', async () => {
    const app = appThat({ url: {} }, async () => { throw Object.assign(new Error('Request timed out'), { code: -32001 }) })

    await expect(sendLink(app, URL, 'Open it', Promise.resolve())).resolves.toBe('dismissed')
  })

  it.each([
    ['does not know the request', -32601],
    ['refuses its content', -32602]
  ])('falls back when the app %s', async (_case, code) => {
    const app = appThat({ url: {} }, async () => { throw Object.assign(new Error('refused'), { code }) })

    await expect(sendLink(app, URL, 'Open it', Promise.resolve())).resolves.toBe('unavailable')
  })
})
