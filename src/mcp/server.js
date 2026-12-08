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

import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ErrorCode as McpErrorCode } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { APP_VERSION } from '../config/constants.js'
import { WdkCliError, ErrorCode } from '../errors/index.js'
import { listNetworks } from '../actions/networks.js'
import { getBalance, getAllBalances } from '../actions/balance.js'
import { getAddress, getAllAddresses } from '../actions/address.js'
import { getHistory } from '../actions/history.js'
import { previewSend } from '../actions/send.js'
import { verifyMessage } from '../actions/message.js'
import { getTransaction, FINALITY_TARGETS } from '../actions/transaction.js'
import { previewSwap } from '../actions/swap.js'
import { createRampUrl } from '../actions/ramp.js'
import { listTokens, getToken } from '../actions/token.js'
import { listMethods, listAllMethods } from '../actions/method.js'
import { listWallets } from '../actions/wallet.js'
import { resolveTokenIdentifier, toBaseUnits } from '../services/token-service.js'
import { confirmMessage, confirmMethod, confirmSend, confirmSwap } from './confirm-page.js'
import { requestCreate } from './create-page.js'
import { PAGE_TIMEOUT_MS } from './page.js'
import { requestUnlock } from './unlock-page.js'

/** @typedef {{ content: { type: 'text', text: string }[], isError?: boolean }} ToolResult */

/**
 * @param {unknown} error
 * @returns {ToolResult}
 */
function errorResult (error) {
  if (error instanceof WdkCliError) {
    const suggestion = error.code === ErrorCode.WALLET_NOT_UNLOCKED
      ? 'Call unlock_wallet to ask the user to unlock it.'
      : error.suggestion
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: error.message,
            code: error.code,
            ...(suggestion ? { suggestion } : {})
          })
        }
      ],
      isError: true
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true }
}

/**
 * @param {unknown} data
 * @returns {ToolResult}
 */
function jsonResult (data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

/**
 * Shows the user a link through the AI app, with MCP's URL elicitation, when
 * the app can do that. The app asks them before it opens the link.
 *
 * @param {import('@modelcontextprotocol/sdk/server/index.js').Server} server - The MCP server.
 * @param {string} url - The link.
 * @param {string} message - What the link is for, in words for the user.
 * @param {Promise<void>} closed - Settles once the link no longer leads anywhere.
 * @returns {ReturnType<import('./page.js').ShowLink>} What came of it.
 */
export async function sendLink (server, url, message, closed) {
  if (!server.getClientCapabilities()?.elicitation?.url) return 'unavailable'

  const elicitationId = randomUUID()
  let action
  try {
    ({ action } = await server.elicitInput({ mode: 'url', elicitationId, url, message }, { timeout: PAGE_TIMEOUT_MS }))
  } catch (error) {
    // An app that refuses the request cannot show links after all. Any other failure,
    // such as no answer or a lost connection, may come after the user saw the link.
    const { code } = /** @type {{ code?: number }} */ (error)
    return code === McpErrorCode.InvalidParams || code === McpErrorCode.MethodNotFound ? 'unavailable' : 'dismissed'
  }
  if (action !== 'accept') return action === 'decline' ? 'declined' : 'dismissed'

  // Lets the app take its prompt down once the page has closed.
  closed.then(server.createElicitationCompletionNotifier(elicitationId)).catch(() => {})
  return 'shown'
}

/**
 * Starts the MCP server over stdio, registering all WDK wallet tools.
 *
 * @returns {Promise<void>}
 */
export async function startMcpServer () {
  const server = new McpServer({
    name: 'wdk-wallet',
    version: APP_VERSION
  })

  server.registerTool(
    'get_networks',
    {
      description: 'List all supported blockchain networks',
      inputSchema: {
        testnet: z.boolean().optional().describe('Filter testnets only'),
        mainnet: z.boolean().optional().describe('Filter mainnets only')
      }
    },
    async ({ testnet, mainnet }) => {
      return jsonResult(listNetworks({ testnet, mainnet }))
    }
  )

  server.registerTool(
    'list_tokens',
    {
      description:
        'List registered tokens. Omit network to return every token across all networks.',
      inputSchema: {
        network: z.string().optional().describe('Filter to a single network')
      }
    },
    async ({ network }) => {
      try {
        return jsonResult(listTokens({ network }))
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'get_token',
    {
      description: 'Get the full registry entry for a single token (network + token).',
      inputSchema: {
        network: z.string().describe('Network name (e.g. ethereum)'),
        token: z.string().describe('Token (e.g. usdt)')
      }
    },
    async ({ network, token }) => {
      try {
        return jsonResult(getToken({ network, token }))
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'list_wallets',
    {
      description:
        'List wallets with their default flag, lock state and session time. ttlMs and ttlRemaining are in milliseconds and appear only on unlocked wallets; ttlMs 0 means the session does not expire. If a task needs a locked wallet, ask the user to run `wdk wallet unlock --name <name>` in a terminal, and never ask for the passphrase.'
    },
    async () => {
      try {
        return jsonResult(await listWallets())
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'create_wallet',
    {
      description:
        'Ask the user to create a new wallet. Only when they ask for a new one: to find or use a wallet they have, call list_wallets. Opens a page in their browser where they choose its passphrase and are shown its seed phrase to write down. NEVER ask for a passphrase or a seed phrase in the conversation, and never offer to keep one. The new wallet starts locked.',
      inputSchema: {
        name: z.string().describe('Name for the new wallet: letters, digits, hyphens and underscores only')
      }
    },
    async ({ name }, { signal }) => {
      try {
        return jsonResult(await requestCreate(name, signal))
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'unlock_wallet',
    {
      description:
        'Ask the user to unlock a wallet. Opens a page in their browser where they type the passphrase and choose how long the wallet stays unlocked. NEVER ask for the passphrase in the conversation.',
      inputSchema: {
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ wallet }, { signal }) => {
      try {
        return jsonResult(await requestUnlock(wallet, signal, (...args) => sendLink(server.server, ...args)))
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'get_address',
    {
      description: 'Get wallet address. Omit network to get addresses for all networks.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('Network name (e.g. ethereum, bitcoin). Omit for all networks.'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        testnet: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include testnet addresses when getting all'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, index, testnet, wallet }) => {
      try {
        if (network) {
          const result = await getAddress({ network, index, wallet })
          return jsonResult(result)
        }
        const result = await getAllAddresses({ index, testnet, wallet })
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'get_balance',
    {
      description:
        'Get wallet balance. Omit network to get balances for all networks with USD values.',
      inputSchema: {
        network: z.string().optional().describe('Network name. Omit for all networks.'),
        token: z
          .string()
          .optional()
          .describe('Registered token (e.g. usdt), omit for native. Use the token tool to list available ones.'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        testnet: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include testnets when getting all'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, token, index, testnet, wallet }) => {
      try {
        if (network) {
          let tokenArg
          if (token) {
            const resolved = resolveTokenIdentifier(network, token)
            tokenArg = resolved.isNative ? undefined : resolved.address
          }
          const result = await getBalance({ network, index, token: tokenArg, wallet })
          return jsonResult(result)
        }
        const result = await getAllBalances({ index, testnet, wallet })
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'get_history',
    {
      description: 'Get transaction history for a network (requires indexer API)',
      inputSchema: {
        network: z.string().describe('Network name (required)'),
        token: z.string().optional().describe('Token filter (e.g. usdt, default: all tokens)'),
        limit: z.number().optional().default(30).describe('Max results (default: 30)'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        fromDate: z.string().optional().describe('Start date (ISO 8601, e.g. 2026-01-01)'),
        toDate: z.string().optional().describe('End date (ISO 8601, e.g. 2026-12-31)'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, token, limit, index, fromDate, toDate, wallet }) => {
      try {
        const result = await getHistory({ network, index, token, limit, fromDate, toDate, wallet })
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'list_methods',
    {
      description:
        'List a wallet module\'s chain-specific methods. Prefer a dedicated tool when one exists. Omit network to list every module\'s methods. Each entry includes its kind (read or write) and parameter schema.',
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe('Network name (e.g. spark). Omit for all modules.')
      }
    },
    async ({ network }) => {
      try {
        if (network) {
          return jsonResult(listMethods({ network }))
        }
        return jsonResult(listAllMethods())
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'call_method',
    {
      description:
        'Invoke a declared method of a network\'s wallet module. Use list_methods first to discover names and parameter schemas. Methods with kind "write" move funds or mutate state: the user is asked to approve them on a page in their browser, so do not ask in the conversation as well.',
      inputSchema: {
        network: z.string().describe('Network name (e.g. spark)'),
        name: z.string().describe('Method name (e.g. claimStaticDeposit)'),
        args: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Method parameters as strings keyed by the declared camelCase name (e.g. {"maxFee": "1000"}, not the kebab-case CLI flag). bigint params take integer strings in base units; a structured param\'s value is a JSON-encoded string.'
          ),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, name, args, index, wallet }, { signal }) => {
      try {
        const result = await confirmMethod({ network, name, args, index, wallet }, signal)
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'send_token',
    {
      description:
        'Send native tokens or ERC-20/SPL tokens. With dryRun=false, the user is shown the recipient, amount and fee on a page in their browser, and it is sent only if they approve there, so do not ask in the conversation as well.',
      inputSchema: {
        to: z.string().describe('Recipient address'),
        amount: z.string().describe('Amount value (decimal by default, e.g. "1.5")'),
        baseUnits: z
          .boolean()
          .optional()
          .describe('Treat amount as base units (wei/satoshi/lamport). Default: false.'),
        network: z.string().describe('Network name (e.g. ethereum, bitcoin)'),
        token: z
          .string()
          .optional()
          .describe('Registered token (e.g. usdt), omit for native. Use the token tool to list available ones.'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        dryRun: z
          .boolean()
          .optional()
          .default(true)
          .describe('Preview transaction without sending (default: true). Set false to execute.'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ to, amount, baseUnits, network, token, index, dryRun, wallet }, { signal }) => {
      try {
        let tokenArg
        if (token) {
          const resolved = resolveTokenIdentifier(network, token)
          tokenArg = resolved.isNative ? undefined : resolved.address
        }

        let resolvedAmount
        if (baseUnits) {
          if (!/^[0-9]+$/.test(amount)) {
            throw new WdkCliError(
              `Amount '${amount}' must be a non-negative integer when baseUnits is true.`,
              ErrorCode.INVALID_AMOUNT
            )
          }
          resolvedAmount = amount
        } else {
          resolvedAmount = toBaseUnits(network, token, amount)
        }
        const sendInput = { network, index, to, amount: resolvedAmount, token: tokenArg, wallet }
        if (dryRun) {
          const preview = await previewSend(sendInput)
          return jsonResult({
            preview: true,
            ...preview,
            message:
              'This is a dry-run preview. Call send_token again with dryRun=false to execute.'
          })
        }
        const result = await confirmSend(sendInput, signal)
        return jsonResult({ success: true, ...result })
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'sign_message',
    {
      description:
        'Sign an arbitrary message with the wallet account\'s private key. The user is shown the exact message on a page in their browser, and it is signed only if they approve there, so do not ask in the conversation as well.',
      inputSchema: {
        network: z.string().describe('Network name (e.g. ethereum, bitcoin)'),
        message: z.string().min(1).describe('Message to sign'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, message, index, wallet }, { signal }) => {
      try {
        const result = await confirmMessage({ network, message, index, wallet }, signal)
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'swap_token',
    {
      description:
        'Swap one token for another on the same chain (or cross-chain when toNetwork is set) via the best available protocol. With dryRun=false, the user is shown the route and amounts on a page in their browser, and it happens only if they approve there, so do not ask in the conversation as well.',
      inputSchema: {
        network: z.string().describe('Source network name (e.g. ethereum)'),
        fromToken: z.string().describe('Token to sell (e.g. usdt). Use the token tool to list available ones.'),
        toToken: z.string().describe('Token to buy (e.g. eth)'),
        toNetwork: z
          .string()
          .optional()
          .describe('Destination network for a cross-chain swap (default: source network)'),
        amountIn: z
          .string()
          .optional()
          .describe('Exact amount to sell (decimal, e.g. "100"). Mutually exclusive with amountOut.'),
        amountOut: z
          .string()
          .optional()
          .describe('Exact amount to receive (decimal, e.g. "0.05"). Mutually exclusive with amountIn.'),
        recipient: z.string().optional().describe('Address that receives the output (default: your account)'),
        protocol: z.string().optional().describe('Force a specific protocol; omit to use the best route'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        dryRun: z
          .boolean()
          .optional()
          .default(true)
          .describe('Preview without executing (default: true). Set false to execute.'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, fromToken, toToken, toNetwork, amountIn, amountOut, recipient, protocol, index, dryRun, wallet }, { signal }) => {
      try {
        const input = {
          kind: /** @type {const} */ ('swap'),
          network,
          index,
          fromToken,
          toToken,
          toNetwork,
          amountIn,
          amountOut,
          recipient,
          protocol,
          wallet
        }
        if (dryRun) {
          const preview = await previewSwap(input)
          return jsonResult({
            preview: true,
            ...preview,
            message: 'This is a dry-run preview. Call swap_token again with dryRun=false to execute.'
          })
        }
        const result = await confirmSwap(input, signal)
        return jsonResult({ success: true, ...result })
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'verify_message',
    {
      description: 'Verify a message signature against the wallet account\'s key.',
      inputSchema: {
        network: z.string().describe('Network name (e.g. ethereum, bitcoin)'),
        message: z.string().describe('Signed message'),
        signature: z.string().describe('Signature to check'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, message, signature, index, wallet }) => {
      try {
        const result = await verifyMessage({ network, message, signature, index, wallet })
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'get_transaction',
    {
      description:
        'Get a transaction\'s normalized receipt by hash. Optionally block until it reaches confirmed or final.',
      inputSchema: {
        network: z.string().describe('Network name (e.g. ethereum, bitcoin)'),
        hash: z.string().describe('Transaction hash'),
        finality: z
          .enum(FINALITY_TARGETS)
          .optional()
          .describe('Block until this finality target is reached; omit to return the current state immediately'),
        timeout: z
          .number()
          .optional()
          .describe('Max wait in milliseconds (requires finality)'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, hash, finality, timeout, index, wallet }) => {
      try {
        const result = await getTransaction({ network, hash, finality, timeout, index, wallet })
        return jsonResult(result)
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  server.registerTool(
    'bridge_token',
    {
      description:
        'Bridge a token to another chain (same token, exact-in) via the best available protocol. With dryRun=false, the user is shown the route and amounts on a page in their browser, and it happens only if they approve there, so do not ask in the conversation as well.',
      inputSchema: {
        network: z.string().describe('Source network name (e.g. ethereum)'),
        token: z.string().describe('Token to bridge (e.g. usdt)'),
        toNetwork: z.string().describe('Destination network name'),
        amount: z.string().describe('Amount to bridge (decimal, e.g. "100")'),
        recipient: z.string().optional().describe('Address that receives the tokens (default: your account)'),
        protocol: z.string().optional().describe('Force a specific protocol; omit to use the best route'),
        index: z.number().optional().default(0).describe('Account index (default: 0)'),
        dryRun: z
          .boolean()
          .optional()
          .default(true)
          .describe('Preview without executing (default: true). Set false to execute.'),
        wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
      }
    },
    async ({ network, token, toNetwork, amount, recipient, protocol, index, dryRun, wallet }, { signal }) => {
      try {
        const input = {
          kind: /** @type {const} */ ('bridge'),
          network,
          index,
          fromToken: token,
          toToken: token,
          toNetwork,
          amountIn: amount,
          recipient,
          protocol,
          wallet
        }
        if (dryRun) {
          const preview = await previewSwap(input)
          return jsonResult({
            preview: true,
            ...preview,
            message: 'This is a dry-run preview. Call bridge_token again with dryRun=false to execute.'
          })
        }
        const result = await confirmSwap(input, signal)
        return jsonResult({ success: true, ...result })
      } catch (e) {
        return errorResult(e)
      }
    }
  )

  const rampInputSchema = {
    network: z.string().describe('Network name (e.g. ethereum, bitcoin)'),
    token: z.string().describe('Crypto asset code (e.g. usdt, eth, btc)'),
    fiatCurrency: z
      .string()
      .optional()
      .default('usd')
      .describe('Fiat currency code (default: usd)'),
    fiatAmount: z
      .string()
      .optional()
      .describe('Fiat amount (e.g. 100 for $100). Mutually exclusive with cryptoAmount.'),
    cryptoAmount: z
      .string()
      .optional()
      .describe('Crypto amount (e.g. 0.05). Mutually exclusive with fiatAmount.'),
    provider: z
      .string()
      .optional()
      .describe('Fiat provider short name; required when more than one is enabled (see list_providers)'),
    index: z.number().optional().default(0).describe('Account index (default: 0)'),
    wallet: z.string().optional().describe('Wallet name (uses default wallet if omitted)')
  }

  async function handleRamp (
    direction,
    { network, token, fiatCurrency, fiatAmount, cryptoAmount, provider, index, wallet }
  ) {
    try {
      const result = await createRampUrl({
        direction,
        network,
        index,
        token,
        fiatCurrency,
        fiatAmount,
        cryptoAmount,
        provider,
        wallet
      })
      const action = direction === 'buy' ? 'Buy' : 'Sell'
      /** @type {ToolResult} */
      const toolResult = {
        content: [
          { type: 'text', text: JSON.stringify(result, null, 2) },
          { type: 'text', text: `[Open ${action} ${result.token.toUpperCase()} on provider](${result.url})` }
        ]
      }
      return toolResult
    } catch (e) {
      return errorResult(e)
    }
  }

  server.registerTool(
    'buy_crypto',
    {
      description:
        'Buy crypto with fiat via on-ramp provider. Returns a signed URL for the user to open.',
      inputSchema: rampInputSchema
    },
    (args) => handleRamp('buy', args)
  )

  server.registerTool(
    'sell_crypto',
    {
      description:
        'Sell crypto for fiat via off-ramp provider. Returns a signed URL for the user to open.',
      inputSchema: rampInputSchema
    },
    (args) => handleRamp('sell', args)
  )

  const transport = new StdioServerTransport()
  await server.connect(transport)
}
