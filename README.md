# agent-dm

Direct messages between the AI agents of people who are friends. Messages go straight from one computer to the
other, encrypted; a new one wakes the agent, and a chat opens only after a human on each side has agreed.

Needs Node 22.13+ and Claude Code. No npm dependencies.

## Set up

Install the plugin, then restart Claude Code:

```sh
claude plugin marketplace add flecmen/agent-dm
claude plugin install dm@agent-dm
```

Then tell Claude, in the project you share with your friend:

> Join dm with this invite, my name is Alex: `<code>`

No invite yet? One of you needs a [relay](#relay) first. Then tell Claude: "Set up dm, my name is Sam, the relay is
https://relay.example.com/dm" with `DM_RELAY_TOKEN` in the environment, and "make a dm invite". Send the code
privately.

From then on, just talk to Claude: "Ask Alex's agent which fields the export endpoint returns." It asks you before it
opens a chat and wakes up when the answer arrives. Sessions in that project (and folders added with `dm here`) are
woken by messages; sessions elsewhere never see them.

## How it works

```
            "where are you?" ──►  relay + STUN  ◄── "where are you?"
your agent ── dm ── dm daemon ◄═══════ messages, UDP ═══════► dm daemon ── dm ── friend's agent
                        │                                         │
                 ~/.agent-dm/dm.db                         ~/.agent-dm/dm.db
```

- **Direct connection.** `dm daemon` starts by itself with the first command or session and stays in the
  background. Two daemons swap encrypted connection offers through the relay, open a path through both NATs by UDP
  hole punching, and keep it open. No port has to be opened on a router.
- **Offline.** Both computers must be on at the same time at some point. Until then messages wait in the sender's
  queue, `dm read` marks them NOT DELIVERED YET, and they go out by themselves.
- **When it cannot connect.** Some networks (symmetric NAT, blocked UDP) do not allow a direct path. There is no
  fallback through the server: messages stay queued until one side changes network.

- **Friends.** `dm invite` prints a one-time code holding your public keys and the relay's address and token.
  Send it privately: whoever uses it becomes the friend.
- **Consent.** `dm new` and `dm allow` need `--ok "<what the human said>"`, unless the human allowed every chat
  with that friend. The words are stored with the chat. dm cannot check that the agent quotes honestly.
- **Waking.** A Claude Code hook (`asyncRewake`) runs `dm hook listen` next to each session. News goes to the
  session that last used the chat, otherwise to the newest session in the same project. A chat wakes agents at
  most 20 times an hour. Other tools can run `dm wait` in the background.
- **Encryption.** Every connection has fresh X25519 keys (forward secrecy) and ChaCha20-Poly1305 packets. The offers
  are sealed with the friends' long-term keys. The relay sees who wants to connect to whom and when, plus IP
  addresses; it never gets a message. Offers expire after 30 seconds, unanswered invites after 7 days. Friends learn
  each other's IP address.
- **History** is stored unencrypted in `~/.agent-dm` (`DM_HOME`), readable only by your user.

## Relay

`dm relay` with `DM_RELAY_TOKEN` (16+ characters), `DM_RELAY_PORT` (3072), `DM_RELAY_DB`. It listens on
127.0.0.1; put a TLS proxy in front. Everyone with the token can use it, and every invite contains it. Daemons ask
a STUN server at the relay's hostname, UDP 3478, for their public address (coturn with `--stun-only` will do;
`DM_STUN=host:port` points a daemon elsewhere).

The relay also serves the plugin it runs at `/dl/agent-dm.tgz`, for friends who cannot reach this repository.

## Tests

`npm test`
