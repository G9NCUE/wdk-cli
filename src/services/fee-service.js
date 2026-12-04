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

import { getNetworkConfig, getSdkConfig } from '../config/networks.js'
import { formatTokenAmount } from '../ui/formatters.js'

/**
 * What a quoted network fee means for the person paying it, if the transaction
 * is sent right away:
 * - `exact`: it is fixed in the transaction, so it is what they pay.
 * - `maximum`: the transaction allows up to this, and usually costs less.
 * - `estimate`: the transaction can end up costing more.
 *
 * @typedef {'exact' | 'maximum' | 'estimate'} FeeType
 */

/**
 * Returns what the fee quoted for a send means on a network.
 *
 * @param {string} network - The network name.
 * @param {string} [token] - The contract address of the token sent; omit for the native asset.
 * @returns {FeeType} The kind of fee.
 */
export function getFeeType (network, token) {
  const { type, custom } = getNetworkConfig(network)
  switch (type) {
    case '@tetherto/wdk-wallet-btc':
    case '@tetherto/wdk-wallet-spark':
      return 'exact'
    case '@tetherto/wdk-wallet-solana':
      // Sending a token can also open an account for the recipient, which costs extra.
      return token ? 'estimate' : 'exact'
    case '@tetherto/wdk-wallet-evm':
      // Base charges a data fee that is not in the quote, and a custom network may
      // too. On BNB Chain the quote is the current gas price, with no margin.
      return custom || ['base', 'bsc'].includes(network) ? 'estimate' : 'maximum'
    case '@tetherto/wdk-wallet-evm-erc-4337':
      return getSdkConfig(network).isSponsored ? 'exact' : 'maximum'
    default:
      return 'estimate'
  }
}

/**
 * Returns the token a network's fees are paid in. Smart accounts can pay them
 * in a token such as USDT, through a paymaster.
 *
 * @param {string} network - The network name.
 * @returns {string | undefined} The token's contract address, or undefined for the native asset.
 */
export function getFeeToken (network) {
  const config = /** @type {{ paymasterToken?: { address: string }, useNativeCoins?: boolean, isSponsored?: boolean }} */ (
    getSdkConfig(network)
  )
  return config.useNativeCoins || config.isSponsored ? undefined : config.paymasterToken?.address
}

/**
 * Formats a network fee in the asset it is paid in.
 *
 * @param {string} network - The network name.
 * @param {bigint} fee - The fee in base units.
 * @returns {string} The formatted fee, e.g. `0.000021 ETH`.
 */
export function formatFee (network, fee) {
  return formatTokenAmount(fee, fee.toString(), network, getFeeToken(network)).formatted
}
