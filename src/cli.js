#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { startBridgeServer, toEnglishError } from './server.js';
import { connectWorkspace } from './connector.js';
import { SAMPLE_BOUNTIES, triageBounties } from './workers/taskbounty.js';

const DEFAULT_HUB_URL = process.env.SIBIDI_URL || process.env.AGENTBRIDGE_URL || 'http://localhost:8787';

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) flags[k] = true;
      else {
        flags[k] = next;
        i++;
      }
    } else pos.push(argv[i]);
  }
  return { pos, flags };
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
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0] || 'server';

  if (cmd === 'server') {
    const port = Number(flags.port || process.env.PORT || 8787);
    const inviteCode = flags.invite || process.env.BRIDGE_INVITE_CODE || '';
    const usersRaw = flags.users || process.env.BRIDGE_USERS || '';
    const stateFile = flags['state-file'] || process.env.STATE_FILE || 'data/state.json';
    const srv = await startBridgeServer({ port, inviteCode, usersRaw, stateFile });
    const mode = { users: 'multi-user (BRIDGE_USERS)', invite: 'invite code', open: 'open' }[srv.authMode];
    console.log(`[Sibidi] Listening on http://localhost:${srv.port}/mcp (mode: ${mode}, state: ${stateFile})`);
    if (srv.authMode === 'open') {
      console.log('[Sibidi] Open mode has no authentication. Set BRIDGE_USERS or --invite before exposing this server.');
    }
    return;
  }

  if (cmd === 'connect') {
    const dir = pos[1] || '.';
    const hubUrl = flags.hub || DEFAULT_HUB_URL;
    const token = flags.token || flags.invite || process.env.BRIDGE_TOKEN || process.env.BRIDGE_INVITE_CODE || '';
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
        }
      }
    });
    process.on('SIGINT', () => {
      conn.close();
      process.exit(0);
    });
    return;
  }

  if (cmd === 'mcp-stdio') {
    const hubUrl = (flags.hub || DEFAULT_HUB_URL).replace(/\/$/, '');
    const token = flags.token || flags.invite || process.env.BRIDGE_TOKEN || '';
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
        if (payload?.id !== undefined) {
          process.stdout.write(
            JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32000, message: err.message } }) + '\n'
          );
        }
      }
    });
    return;
  }

  if (cmd === 'worker' && pos[1] === 'taskbounty') {
    // parseArgs gives a flag the word that follows it, so "--dry-run false" lands here instead of being ignored.
    if (![undefined, true].includes(flags['dry-run'])) {
      throw new Error('--dry-run takes no value: this command never submits anything to TaskBounty.');
    }
    for (const name of ['file', 'model-hint']) {
      if (flags[name] === true) throw new Error(`--${name} needs a value.`);
    }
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
    return;
  }
  if (cmd === 'worker') throw new Error('Unknown worker. Available: taskbounty.');

  console.log(
    'Sibidi by Coris Labs - universal MCP mission-key gateway\n\n' +
      'Usage:\n' +
      '  sibidi server [--port 8787] [--users "me:tok1,friend:tok2"] [--invite code] [--state-file data/state.json]\n' +
      '  sibidi connect <folder> --hub <URL> [--name my-project] [--token <tok>]\n' +
      '  sibidi mcp-stdio --hub <URL> [--token <tok>]\n' +
      '  sibidi worker taskbounty --dry-run [--file bounty.json] [--model-hint <model>]'
  );
}

main().catch((e) => {
  console.error('[Sibidi] Error:', toEnglishError(e.message));
  process.exit(1);
});
