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

const config = {}

jest.unstable_mockModule('../../../src/services/config-service.js', () => ({
  configService: { get: (key) => config[key] }
}))

const { getFeeType, getFeeToken, formatFee } = await import('../../../src/services/fee-service.js')
const { NETWORKS } = await import('../../../src/config/networks.js')

const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7'

beforeEach(() => {
  for (const key of Object.keys(config)) delete config[key]
})

describe('getFeeType', () => {
  it.each([
    ['bitcoin', 'exact'],
    ['spark', 'exact'],
    ['solana', 'exact'],
    ['ethereum', 'maximum'],
    ['arbitrum', 'maximum'],
    ['smart-account-base', 'maximum'],
    ['base', 'estimate'],
    ['bsc', 'estimate'],
    ['tron', 'estimate']
  ])('%s: %s', (network, type) => {
    expect(getFeeType(network)).toBe(type)
  })

  it('does not promise the cost of a Solana token transfer, which can open an account', () => {
    expect(getFeeType('solana', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')).toBe('estimate')
  })

  it('does not promise a maximum on a custom network', () => {
    config.customNetworks = { optimism: { type: '@tetherto/wdk-wallet-evm', module: '@tetherto/wdk-wallet-evm', displayName: 'Optimism' } }

    expect(getFeeType('optimism')).toBe('estimate')
  })
})

describe('a sponsored smart account', () => {
  it('pays exactly nothing', () => {
    config['networks.smart-account-ethereum'] = { isSponsored: true }

    expect(getFeeType('smart-account-ethereum')).toBe('exact')
  })
})

describe('the asset a fee is paid in', () => {
  it.each(Object.keys(NETWORKS).filter((n) => n.startsWith('smart-account-')))(
    'is known for %s, even when the saved config predates it',
    (network) => {
      expect(formatFee(network, 85_000n)).toMatch(/^0\.085 USDT0?$/)
    }
  )

  it('is the native asset by default', () => {
    expect(getFeeToken('ethereum')).toBeUndefined()
    expect(formatFee('ethereum', 21_000_000_000_000n)).toBe('0.000021 ETH')
  })

  it('is the paymaster token on a smart account', () => {
    config['networks.smart-account-ethereum'] = { paymasterToken: { address: USDT } }

    expect(getFeeToken('smart-account-ethereum')).toBe(USDT)
    expect(formatFee('smart-account-ethereum', 85_000n)).toBe('0.085 USDT')
  })

  it.each(['useNativeCoins', 'isSponsored'])('is the native asset on a smart account with %s', (mode) => {
    config['networks.smart-account-ethereum'] = { paymasterToken: { address: USDT }, [mode]: true }

    expect(getFeeToken('smart-account-ethereum')).toBeUndefined()
  })
})
