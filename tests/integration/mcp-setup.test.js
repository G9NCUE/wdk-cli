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

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Cli } from './helpers.js'

// The stand-in `claude` command is a shell script, and Claude Desktop's config
// lives elsewhere on Windows.
const describeOnPosix = process.platform === 'win32' ? describe.skip : describe

const ENV = { XDG_CONFIG_HOME: '/data/wdk' }
const CURRENT = { command: process.execPath, args: [expect.stringMatching(/\/bin\/wdk-mcp\.mjs$/)] }

/** @type {Cli} */
let cli

beforeEach(() => {
  cli = new Cli()
})

afterEach(() => {
  cli.cleanup()
})

describeOnPosix('wdk mcp with Claude Desktop', () => {
  /** @type {string} */
  let file
  const write = (servers) => writeFileSync(file, JSON.stringify({ mcpServers: servers }))
  const servers = () => JSON.parse(readFileSync(file, 'utf8')).mcpServers
  const mcp = async (command) => (await cli.run(['mcp', command, '--ai-tool', 'claude-desktop'])).output

  beforeEach(() => {
    file = process.platform === 'darwin'
      ? join(cli.home, 'Library/Application Support/Claude/claude_desktop_config.json')
      : join(cli.configHome, 'Claude/claude_desktop_config.json')
    mkdirSync(dirname(file), { recursive: true })
  })

  it('adds the server and finds it again', async () => {
    const output = await mcp('setup')

    expect(output).toContain('Added wdk-mcp to Claude Desktop')
    expect(output).not.toContain('Could not verify')
    expect(servers()).toEqual({ 'wdk-mcp': CURRENT })
    expect(await mcp('verify-setup')).toContain('WDK MCP server found in Claude Desktop')
  })

  it('replaces an entry under the former name, keeping its environment and the other servers', async () => {
    write({ other: {}, 'wdk-wallet': { command: 'old', env: ENV } })

    expect(await mcp('setup')).toContain('Replaced the old wdk-wallet entry')
    expect(servers()).toEqual({ other: {}, 'wdk-mcp': { ...CURRENT, env: ENV } })
  })

  it('drops a leftover entry under the former name when the server is already set up', async () => {
    write({ 'wdk-mcp': { command: 'mine' }, 'wdk-wallet': {} })

    expect(await mcp('setup')).toContain('wdk-mcp is already configured')
    expect(servers()).toEqual({ 'wdk-mcp': { command: 'mine' } })
  })

  it.each(['wdk-mcp', 'wdk-wallet'])('lists and removes an entry named %s', async (name) => {
    write({ other: {}, [name]: {} })

    expect((await cli.run(['mcp', 'list'])).output).toMatch(/Claude Desktop +✓ configured/)
    expect(await mcp('remove')).toContain('Removed wdk-mcp')
    expect(servers()).toEqual({ other: {} })
  })

  it('does not report a broken config file as not configured', async () => {
    writeFileSync(file, '{ "mcpServers": {')

    expect(await mcp('remove')).toContain('Invalid JSON in config file')
  })
})

const NODE_AND_SCRIPT = `${process.execPath} \\S+/bin/wdk-mcp\\.mjs`

describeOnPosix.each([
  {
    aiTool: 'claude-code',
    command: 'claude',
    list: (name) => writeFileSync(join(cli.home, '.claude.json'), JSON.stringify({ mcpServers: { [name]: { env: ENV } } })),
    add: new RegExp(`^mcp add -s user wdk-mcp -e XDG_CONFIG_HOME=/data/wdk -- ${NODE_AND_SCRIPT}$`),
    remove: 'mcp remove -s user'
  },
  {
    aiTool: 'openclaw',
    command: 'openclaw',
    list: (name) => {
      writeFileSync(join(cli.home, 'list'), `MCP servers:\n- wdk-mcp-toolkit\n- ${name}\n`)
      mkdirSync(join(cli.home, '.openclaw'), { recursive: true })
      writeFileSync(join(cli.home, '.openclaw/openclaw.json'), JSON.stringify({ mcp: { servers: { [name]: { env: ENV } } } }))
    },
    add: new RegExp(`^mcp set wdk-mcp \\{"command":"${process.execPath}","args":\\["\\S+/bin/wdk-mcp\\.mjs"\\],"env":\\{"XDG_CONFIG_HOME":"/data/wdk"\\}\\}$`),
    remove: 'mcp unset'
  }
])('wdk mcp with $aiTool', ({ aiTool, command, list, add, remove }) => {
  const realPath = process.env.PATH
  const changes = () => readFileSync(join(cli.home, 'calls'), 'utf8').split('\n').filter((c) => /^mcp (add|set|remove|unset) /.test(c))
  const mcp = async (action) => (await cli.run(['mcp', action, '--ai-tool', aiTool])).output

  /**
   * Puts a stand-in for the AI tool's command first in PATH. It records its
   * calls and, for OpenClaw, lists the servers.
   *
   * @param {string} [failing] - The `mcp` subcommand that should fail.
   * @returns {void}
   */
  function installCommand (failing = 'none') {
    writeFileSync(
      join(cli.home, command),
      `#!/bin/sh\necho "$*" >> '${cli.home}/calls'\n[ "$2" = list ] && cat '${cli.home}/list'\n[ "$2" != ${failing} ]\n`,
      { mode: 0o755 }
    )
    process.env.PATH = `${cli.home}:${realPath}`
  }

  beforeEach(() => {
    writeFileSync(join(cli.home, 'calls'), '')
    installCommand()
  })

  it('adds the server with the environment of the former entry, then drops that entry', async () => {
    list('wdk-wallet')

    const output = await mcp('setup')

    expect(output).toContain('Added wdk-mcp')
    expect(output).toContain('Permission rules that name wdk-wallet')
    expect(changes()).toEqual([expect.stringMatching(add), `${remove} wdk-wallet`])
  })

  it('keeps the former entry when adding the server fails', async () => {
    list('wdk-wallet')
    installCommand(add.source.split(' ')[1])

    expect(await mcp('setup')).toContain('Failed to add wdk-mcp')
    expect(changes()).toEqual([expect.stringMatching(add)])
  })

  it('says so when the former entry could not be removed', async () => {
    list('wdk-wallet')
    installCommand(remove.split(' ')[1])

    expect(await mcp('setup')).toContain('Could not remove the old wdk-wallet entry')
  })

  it.each(['wdk-mcp', 'wdk-wallet'])('removes an entry named %s', async (name) => {
    list(name)

    expect(await mcp('remove')).toContain('Removed wdk-mcp')
    expect(changes()).toEqual([`${remove} ${name}`])
  })
})
