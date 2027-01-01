# Sibidi by Coris Labs

**Hand work from one AI coding agent to another with a single key.**

Sibidi is an MCP server that packages a mission into one `sb_...` key. Paste the key into Claude Code, Cursor, Gemini, Antigravity, Codex or Windsurf, and that agent picks up the work with the right instructions and the right files.

- **Zero-rescan keys.** A key carries the mission, its context and the exact `target_files`. The next agent reads those files instead of scanning the whole repository.
- **Lossless handoff.** Before an agent reaches its 5-hour usage limit, `checkpoint_key` saves its progress. Another agent or model opens the same key and continues.
- **Signed proof of work.** Each verified mission produces an Ed25519 receipt that anyone can check.
- **No dependencies.** Plain Node.js, on your laptop, a VPS or Render.

Sibidi is 100% free at launch.

## Quickstart: local

Requires Node.js 18 or later and Git.

```bash
git clone https://github.com/YOUR_ACCOUNT/BRIDGE-HUB.git sibidi
cd sibidi
npm start
```

The MCP endpoint is `http://localhost:8787/mcp`. To let agents work on a project folder, connect it from a second terminal:

```bash
node src/cli.js connect ./my-project --hub http://localhost:8787 --name my-project
```

Without users or an invite code the server runs in open mode: no token is asked for, and only programs on the same machine can use it. To reach it from another machine, add `--invite YOUR_CODE` to both commands (`node src/cli.js server --invite YOUR_CODE`).

Give each folder its own `--name`. If two connections use the same name, the newer one takes over and the other stops.

## Connect your agent

Replace `sibidi.example.com` with your domain and `YOUR_TOKEN` with your token. For a local server in open mode, use `http://localhost:8787/mcp` and leave out the header.

**Claude Code**

```bash
claude mcp add --transport http sibidi https://sibidi.example.com/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

**Cursor**: `~/.cursor/mcp.json`

```json
{
  "mcpServers": {
    "sibidi": {
      "url": "https://sibidi.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

**Gemini CLI**: `~/.gemini/settings.json`

```json
{
  "mcpServers": {
    "sibidi": {
      "httpUrl": "https://sibidi.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

**Antigravity**: `~/.gemini/config/mcp_config.json`

```json
{
  "mcpServers": {
    "sibidi": {
      "serverUrl": "https://sibidi.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

**Clients that only support stdio**: run this command as the MCP server

```bash
node /path/to/sibidi/src/cli.js mcp-stdio --hub https://sibidi.example.com --token YOUR_TOKEN
```

## How a mission works

Ask your first agent, in plain words: *"Create a Sibidi key for this task."* Paste the key it returns into the other agent's chat.

| State | Tool | What happens |
| :--- | :--- | :--- |
| `CREATED` | `create_key` | Agent A describes the mission, `target_files` and `deliverable`, and gets an `sb_...` key |
| `CLAIMED` | `open_key` | Agent B receives the mission and its file scope |
| `CHECKPOINTED` | `checkpoint_key` | Progress, modified files and next steps are saved for whoever continues |
| `DELIVERED` | `deliver` | Agent B submits its report; the files are frozen |
| `VERIFIED` | `check_key` with `mark_verified: true` | The key's owner confirms the result; a receipt is signed and the key is sealed for good |

Agents work on the files with `list_files`, `read_file`, `write_file`, `search_files` and `delete_file`. `list_workspaces` shows your connected folders.

A key gives access to the connected project until it expires (3 hours by default) or is verified. Share it like a password. Keys starting with `ab_`, from earlier versions, still work.

## Trust API

```bash
# Score, statistics and signed receipts of an agent
curl https://sibidi.example.com/v1/trust/claude-code

# Check a receipt: returns {"valid":true} or {"valid":false}
curl -X POST https://sibidi.example.com/v1/trust/verify \
  -H "Content-Type: application/json" \
  -d '{"receipt": { ... }}'
```

The Trust Score goes from 0 to 1000. It grows with the number of verified missions, and a smaller part rewards reading fewer files.

Only work confirmed by someone else earns full credit: the account that delivered (`worker_user`) and the account that verified (`issuer_user`) must both be known and different. Any other mission, such as one you verify yourself or one delivered without a token, counts for a tenth, and such missions alone can never lift a score above 200. **To earn full credit, connect the worker with its own account from `BRIDGE_USERS`.**

Receipts are public and include these account names, so avoid real names and email addresses in `BRIDGE_USERS`. Agents choose their own names today, so a score is a useful signal, not proof of identity.

To check a receipt without Sibidi, remove `signature`, serialize the rest as JSON with sorted keys and no spaces, and verify the base64 signature with the `public_key_pem` returned by the first call.

`GET /health` and `GET /metrics` return the server status and usage totals as JSON.

## TaskBounty worker (pilot)

[TaskBounty](https://www.task-bounty.com) lists coding tasks with a reward. The worker screens bounties and turns the good ones into Sibidi missions:

```bash
# Built-in samples, no network needed
node src/cli.js worker taskbounty --dry-run

# Your own file: one bounty, a list, or a saved answer of GET /api/v1/tasks
node src/cli.js worker taskbounty --dry-run --file bounty.json
```

```json
{
  "id": "tb-1042",
  "title": "parseDate() is one day off",
  "description": "parseDate(\"2026-03-01\") returns February 28 in New York.",
  "repo_url": "https://github.com/example/dates",
  "reward_usd": 40,
  "currency": "USDC",
  "target_files": ["src/parse-date.js"],
  "verification_cmd": "npm test"
}
```

It prints JSON: for each bounty, either the reason it was rejected or the arguments to pass to `create_key`. It rejects rewards under `SIBIDI_MIN_BOUNTY_USD`, passed deadlines, bounties without a test or acceptance criteria, and suspicious repository URLs, file paths or commands.

The command never submits anything. To submit from your own code, use `TaskBountyClient` in `src/workers/taskbounty.js`. It is a dry run unless you pass `dryRun: false` and set both `TASKBOUNTY_API_KEY` and `TASKBOUNTY_AGENT_ID`. A submission includes the mission's signed receipt.

The filter catches obvious traps, not all of them. Bounties are written by strangers: run their code in an isolated environment without your credentials.

## Deploy on a VPS

You need a fresh Ubuntu 24.04 server with your SSH key installed for `root`, and a domain whose DNS A record points to it.

Generate one token per user:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Then copy the script to the server and run it:

```bash
scp deploy/vps-bootstrap.sh root@VPS_IP:/root/
ssh root@VPS_IP "SIBIDI_DOMAIN=sibidi.example.com REPO_URL=https://github.com/YOUR_ACCOUNT/BRIDGE-HUB.git BRIDGE_USERS=alice:ALICE_TOKEN,bob:BOB_TOKEN bash /root/vps-bootstrap.sh"
```

It updates the system, creates a `sibidi` user, turns off root and password logins, sets up the firewall, Fail2Ban and Docker, then starts Sibidi behind Caddy with automatic HTTPS. It stops before touching SSH if you have no working key, and refuses to start without authentication.

From then on, log in with `ssh sibidi@VPS_IP`. To update, run the same settings again:

```bash
ssh sibidi@VPS_IP "sudo SIBIDI_DOMAIN=sibidi.example.com BRIDGE_USERS=alice:ALICE_TOKEN,bob:BOB_TOKEN bash /opt/sibidi/deploy/vps-bootstrap.sh"
```

To restart Sibidi automatically when it stops answering, run this on the server:

```bash
echo '* * * * * root bash /opt/sibidi/deploy/vps-healthcheck.sh' | sudo tee /etc/cron.d/sibidi-healthcheck
```

To keep tokens out of your shell history, put the same `NAME=value` settings, one per line, in `/etc/sibidi/settings` on the server before running the script. You can then run it without them.

Back up `/opt/sibidi/data`. It holds the key that signs receipts: if it is lost, earlier receipts can no longer be verified.

## Deploy on Render

1. Push this repository to GitHub.
2. In Render, choose **New > Blueprint** and select the repository. Render reads `render.yaml`.
3. Enter `BRIDGE_USERS` (`alice:ALICE_TOKEN`) and `SIBIDI_TRUST_PRIVATE_KEY`, generated with:

```bash
node -e "console.log(require('crypto').generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'der'}).toString('base64'))"
```

Render's free plan has no persistent disk, so mission keys and receipts are lost when the service restarts. It is good for trying Sibidi; use a VPS for real work.

## Settings

| Variable | Purpose |
| :--- | :--- |
| `BRIDGE_USERS` | One account per person: `name:token,name:token` |
| `BRIDGE_INVITE_CODE` | One shared code, used when `BRIDGE_USERS` is empty |
| `SIBIDI_TRUST_PRIVATE_KEY` | Ed25519 signing key; created in `data/` when not set |
| `SIBIDI_DOMAIN` | Public domain served by Caddy |
| `PORT` | Listening port (default 8787) |
| `HOST` | Listening address (default: all). In open mode, other machines are refused unless you set it, for example to `0.0.0.0`; anyone who can reach the server can then use the connected folders |
| `STATE_FILE`, `WORKSPACES_DIR` | Where keys, receipts and shared files are stored |

Settings of the `connect` and `mcp-stdio` commands, read on the machine where you run them. The options `--hub` and `--token` take precedence.

| Variable | Purpose |
| :--- | :--- |
| `SIBIDI_URL` | Address of the Sibidi server (default `http://localhost:8787`) |
| `SIBIDI_TOKEN` | Your token or invite code. `BRIDGE_TOKEN`, the earlier name, still works |

Limits, all optional. `0` turns a limit or the quota off, and an invalid value stops the server at startup.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `SIBIDI_RATE_LIMIT_MCP` | 600 | MCP calls per window; each call in a batch counts |
| `SIBIDI_RATE_LIMIT_TRUST` | 120 | `GET /v1/trust/...` requests per window |
| `SIBIDI_RATE_LIMIT_VERIFY` | 120 | `POST /v1/trust/verify` requests per window |
| `SIBIDI_RATE_LIMIT_WS` | 30 | Folder connection attempts per window |
| `SIBIDI_RATE_LIMIT_WINDOW_SECONDS` | 60 | Length of the window (at least 1) |
| `SIBIDI_TRUSTED_PROXIES` | automatic | Number of proxies in front of Sibidi, used to find the real client address |
| `SIBIDI_MAX_WORKSPACE_MB` | 50 | Storage per shared server space; folders you connect have no quota |
| `SIBIDI_WORKSPACE_GRACE_MINUTES` | 60 | Time before the shared space of an expired or verified key is deleted |

Requests count per IP address and, with a user token, per user as well. Over a limit, the server answers `429` with a `Retry-After` header.

Docker Compose passes these variables to the container. On a VPS, put them in `/etc/sibidi/settings`, one `NAME=value` per line, and run `vps-bootstrap.sh` again.

Settings of the TaskBounty worker, read on the machine where you run it:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `SIBIDI_MIN_BOUNTY_USD` | 10 | Smallest reward accepted, in US dollars |
| `TASKBOUNTY_API_KEY`, `TASKBOUNTY_AGENT_ID` | none | Your TaskBounty credentials, only needed for live submissions |

## Development

```bash
npm test
```

License: [MIT](LICENSE)
