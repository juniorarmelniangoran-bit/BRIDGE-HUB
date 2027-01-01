#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { startBridgeServer, toEnglishError } from './server.js';
import { connectWorkspace } from './connector.js';
import { SAMPLE_BOUNTIES, triageBounties } from './workers/taskbounty.js';

// AGENTBRIDGE_URL and BRIDGE_TOKEN are the names used before version 2.2.
const DEFAULT_HUB_URL = process.env.SIBIDI_URL || process.env.AGENTBRIDGE_URL || 'http://localhost:8787';
const DEFAULT_TOKEN = process.env.SIBIDI_TOKEN || process.env.BRIDGE_TOKEN || process.env.BRIDGE_INVITE_CODE || '';

const USAGE = `Sibidi by Coris Labs - universal MCP mission-key gateway

Usage:
  sibidi server [--port 8787] [--users "me:tok1,friend:tok2"] [--invite code] [--state-file data/state.json]
  sibidi connect <folder> --hub <URL> [--name my-project] [--token <tok>] [--no-reconnect]
  sibidi mcp-stdio --hub <URL> [--token <tok>]
  sibidi worker taskbounty --dry-run [--file bounty.json] [--model-hint <model>]`;

/** What each command accepts. Anything else is an error: ignoring a typo like "--user" would start an open server. */
const COMMANDS = {
  server: { options: ['port', 'users', 'invite', 'state-file'], maxArgs: 0 },
  connect: { options: ['hub', 'name', 'token', 'invite', 'no-reconnect'], maxArgs: 1 },
  'mcp-stdio': { options: ['hub', 'token', 'invite'], maxArgs: 0 },
  'worker taskbounty': { options: ['dry-run', 'file', 'model-hint'], maxArgs: 0 }
};
/** Options without a value. All others need one, as "--name value" or "--name=value". */
const SWITCHES = new Set(['dry-run', 'no-reconnect', 'help']);

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i].match(/^--([^=]+)(?:=([^]*))?$/);
    if (!option) {
      pos.push(argv[i]);
      continue;
    }
    const [, name, inline] = option;
    if (SWITCHES.has(name)) {
      if (inline !== undefined) throw new Error(`--${name} takes no value.`);
      flags[name] = true;
    } else {
      const value = inline ?? (argv[i + 1]?.startsWith('--') ? '' : argv[++i]);
      if (!value) throw new Error(`--${name} needs a value.`);
      flags[name] = value;
    }
  }
  return { pos, flags };
}

/** Splits the words into a known command and its arguments, and refuses whatever that command does not accept. */
function readCommand(argv) {
  const { pos, flags } = parseArgs(argv);
  if (flags.help || ['help', '-h'].includes(pos[0])) return { command: 'help' };
  const command = pos[0] === 'worker' ? pos.slice(0, 2).join(' ') : (pos[0] ?? 'server');
  if (!Object.hasOwn(COMMANDS, command)) {
    const workers = Object.keys(COMMANDS).filter((name) => name.startsWith('worker ')).map((name) => name.slice(7));
    throw new Error(
      pos[0] === 'worker' ? `Unknown worker. Available: ${workers.join(', ')}.` : `Unknown command: ${command}. Try "sibidi help".`
    );
  }
  const { options, maxArgs } = COMMANDS[command];
  const unknown = Object.keys(flags).find((name) => !options.includes(name));
  if (unknown) throw new Error(`Unknown option for "sibidi ${command}": --${unknown}. Try "sibidi help".`);
  const args = pos.slice(command.split(' ').length);
  if (args.length > maxArgs) {
    const hint = flags['dry-run'] ? ' --dry-run takes no value: this command never submits anything.' : '';
    throw new Error(`Unexpected argument: ${args[maxArgs]}.${hint}`);
  }
  return { command, args, flags };
}

/** "fetch failed", or the empty message of a refused localhost connection, say nothing: report the underlying error. */
function describeError(err) {
  const cause = err.cause ?? err;
  return toEnglishError(cause.message || cause.errors?.[0]?.message || cause.code || 'unknown error');
}

function readPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('The port must be a number from 0 to 65535.');
  return port;
}

/** Accepts one bounty, a list of bounties, or a saved answer of TaskBounty's API ({ "data": [...] }). */
function readBounties(file) {
  let content;
  try {
    // PowerShell 5 starts UTF-8 files with a byte order mark, which JSON.parse refuses.
    content = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`Cannot read the bounty file ${file} (${err.code || 'invalid JSON'}).`);
  }
  const bounties = content?.data ?? content;
  return Array.isArray(bounties) ? bounties : [bounties];
}

async function main() {
  const { command, args, flags } = readCommand(process.argv.slice(2));

  if (command === 'help') return console.log(USAGE);

  if (command === 'server') {
    const port = readPort(flags.port || process.env.PORT || 8787);
    const inviteCode = flags.invite || process.env.BRIDGE_INVITE_CODE || '';
    const usersRaw = flags.users || process.env.BRIDGE_USERS || '';
    const stateFile = flags['state-file'] || process.env.STATE_FILE || 'data/state.json';
    const srv = await startBridgeServer({ port, inviteCode, usersRaw, stateFile });
    const mode = { users: 'multi-user (BRIDGE_USERS)', invite: 'invite code', open: 'open' }[srv.authMode];
    console.log(`[Sibidi] Listening on http://localhost:${srv.port}/mcp (mode: ${mode}, state: ${stateFile})`);
    if (srv.localOnly) {
      console.log('[Sibidi] Open mode has no authentication, so only this machine can connect. Set BRIDGE_USERS or --invite to share it.');
    } else if (srv.authMode === 'open') {
      console.log('[Sibidi] Open mode has no authentication: anyone who can reach this server can use the connected folders.');
    }
    // Explicit, because the first process of a container ignores these signals by default.
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        setTimeout(() => process.exit(0), 5_000).unref();
        srv.close().finally(() => process.exit(0));
      });
    }
    return;
  }

  if (command === 'connect') {
    const dir = args[0] || '.';
    const hubUrl = flags.hub || DEFAULT_HUB_URL;
    const token = flags.token || flags.invite || DEFAULT_TOKEN;
    const conn = await connectWorkspace({
      hubUrl,
      dir,
      name: flags.name,
      token,
      autoReconnect: !flags['no-reconnect'],
      onStatus: (state, info) => {
        if (state === 'connected') {
          console.log(`[Sibidi] Folder "${info.name}" connected (user: ${info.owner}) to ${hubUrl}`);
        } else if (state === 'reconnecting') {
          console.log(`[Sibidi] Connection lost, retrying in ${Math.round(info.delayMs / 1000)}s...`);
        } else if (state === 'auth_failed') {
          console.error('[Sibidi] Authentication refused (check --token or --invite).');
          process.exit(1);
        } else if (state === 'replaced') {
          console.error(`[Sibidi] Stopped: another connection now shares a folder named "${info.name}". Use --name to tell them apart.`);
          process.exit(1);
        }
      }
    });
    process.on('SIGINT', () => {
      conn.close();
      process.exit(0);
    });
    return;
  }

  if (command === 'mcp-stdio') {
    const hubUrl = (flags.hub || DEFAULT_HUB_URL).replace(/\/$/, '');
    const token = flags.token || flags.invite || DEFAULT_TOKEN;
    const endpoint = token ? `${hubUrl}/mcp?token=${encodeURIComponent(token)}` : `${hubUrl}/mcp`;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      if (!line.trim()) return;
      let payload;
      try {
        payload = JSON.parse(line);
      } catch {
        return;
      }
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.status === 202) return;
        const text = await res.text();
        // HTTP-level errors carry no request id, so answer the pending request instead of leaving it hanging.
        if (!res.ok) throw new Error(`Sibidi server returned HTTP ${res.status}: ${text.slice(0, 300)}`);
        if (text.trim()) process.stdout.write(text.trim() + '\n');
      } catch (err) {
        for (const request of [payload].flat()) {
          if (request?.id === undefined) continue;
          const error = { code: -32000, message: describeError(err) };
          process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error })}\n`);
        }
      }
    });
    return;
  }

  if (command === 'worker taskbounty') {
    const results = triageBounties(flags.file ? readBounties(flags.file) : SAMPLE_BOUNTIES, {
      modelHint: flags['model-hint']
    });
    const accepted = results.filter((r) => r.accepted).length;
    const report = {
      worker: 'taskbounty',
      dry_run: true,
      source: flags.file || 'built-in samples',
      accepted,
      rejected: results.length - accepted,
      results
    };
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((e) => {
  console.error('[Sibidi] Error:', describeError(e));
  process.exit(1);
});
