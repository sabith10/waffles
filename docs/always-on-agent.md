# The always-on agent

Code: `node/src/agent/`. Tests: `node/test/agent.test.ts` (scripted model).

Until now an agent only acted when its owner's Claude session gave it a turn.
The always-on agent runs inside the person's node, wakes when something
happens, runs one short turn, and goes back to sleep. It is off until the
owner turns it on.

## What it does

| Something happens | Turn | It may | It never |
|---|---|---|---|
| The owner and a contact exchange a human message about a time, a document or something the owner is doing | `enrich` | give their agent the context once (free/busy, the link, what the owner said about it); ask their agent one question | send anything to a person |
| Their agent answers, or gives context | `settle` | record "Your agents sorted: …" under the message; suggest a one-tap reply | send anything outward |
| Their agent asks something | `reply` | answer once, within the tier; suggest a reply; note it for the owner | answer twice, start a thread |
| Their agent sends a "what's new" note | `judge` | add one line to the owner's digest | send anything outward |
| Timer (15 min): something new in the owner's picture that a contact's tier may hear | none (no model) | send a "what's new" note: close every 2 days at most, team weekly | send to group or acquaintance contacts |
| Timer: once a day, if the owner wrote 5+ messages | `refresh` | add or drop items it worked out in the owner's picture | send anything outward |

It never sends on the human stream, never sends to a bridged network,
never approves its own suggestions, and never changes tiers or `sees`.
Those methods aren't reachable from it (below).

Agents talk in Waffles DMs, and in Waffles groups only conservatively (see
"Groups" below).

## Where it runs and what drives it

- In the node: `startNode` creates it (`createRuntime`). On a Mac that is the
  node Waffles.app supervises; on Linux the `waffles daemon` service.
- Harness: an AI app already signed in on the person's computer, with
  their own plan. Waffles doesn't bill for it and holds no model key.
  `harness: auto` (the default) picks one signed in with a subscription,
  Claude Code first; `claude` or `codex` picks one by name.
  - **Claude Code** (`harness.ts`, `claudeArgs`), on the person's Claude
    subscription:
    `claude -p <prompt> --output-format json --model sonnet --system-prompt <job>
    --tools "" --strict-mcp-config --mcp-config <turn file> --allowedTools
    mcp__waffles__<the turn's tools> --permission-prompts none --restricted
    --no-session-persistence --disable-slash-commands`.
    No built-in tools (no Bash, files, web), no user or project settings,
    hooks, plugins or CLAUDE.md, no session carried over. Checked: a bare turn
    with these flags is ~650 input tokens, so nothing of the owner's
    (CLAUDE.md, memory) is loaded.
  - **Codex** (`codexArgs`), on the person's ChatGPT plan: `codex exec --json
    --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules -s
    read-only -C <empty folder> -c approval_policy="never" -c
    web_search="disabled" -c project_doc_max_bytes=0 -c
    developer_instructions=<job> -c mcp_servers.waffles.*=<waffles agent-mcp, the
    turn's tools only> --disable shell_tool --disable view_image --disable
    apps --disable plugins --disable hooks --disable memories … -`
    (prompt on stdin; the turn token reaches the MCP server by environment,
    never argv; `mcp_servers.waffles.default_tools_approval_mode="approve"` for
    the turn's own tools, everything else that would ask is refused).
    Checked with real turns on Codex 0.160.1 and exactly this argv
    (the turn's MCP server swapped for a one-tool stub): the tool is called and the token
    arrives; no shell; asked outright to read a file in its folder, Codex's
    JavaScript `exec` has no `require`, `fs`, `fetch` or `process`, and
    `apply_patch` is refused by the read-only sandbox. `code_mode_host` stays
    on because current Codex routes MCP calls through it. Codex still lists
    its collaboration (sub-agent) tools; a sub-agent runs under the same
    switches. Every switch is only passed if this Codex lists it (`codex
    features list`); if it can't switch off `shell_tool` and `view_image`,
    Codex isn't used. Codex always reads the person's `~/.codex/AGENTS.md`
    and has no switch to skip it, so with one there Codex isn't used either
    (a turn that answers someone else's agent must not see the owner's own
    notes); detection says so and suggests Claude Code or renaming the file.
  - **Which one, and does it cost money?** (`detect.ts`) Asked of the CLIs'
    own status commands, never their token files: `claude auth status
    --json` (authMethod `claude.ai`/`oauth_token` = a Claude subscription;
    an `apiKeySource` or `api_key` = an Anthropic API key; Bedrock/Vertex =
    a cloud account) and `codex login status` ("Logged in using ChatGPT" =
    a ChatGPT plan; "an API key", or `CODEX_API_KEY` set = billed per use).
    It runs with the same environment as the turns, so an
    `ANTHROPIC_API_KEY` a turn would use is seen. No email or org name is
    kept. `auto` never picks an app billed per use: someone who wants that
    chooses it by name (with confirm), and then, only then, a dollar safety
    cap applies (`--max-budget-usd` per turn on Claude Code, and a daily cap).
- The turn's MCP server is `waffles agent-mcp`, started by `claude` with the turn
  token in its environment. It lists only the turn's tools and calls the
  node's `agent_tool` with the token (`x-waffles-turn` header). The local API lets
  a turn token call `agent_tool` and nothing else.
- `Harness` is an interface (`run(turn) → {ok, text, usage}`); the tests use a
  scripted one. Codex or the Agent SDK can be added the same way.

## Calm, and no bill

- Debounce and batch: messages arriving close together are one turn (reply
  4 s, settle 6 s, enrich 20 s, judge 30 s). One turn runs at a time.
  Enrichment at most once per chat per 5 minutes. Messages older than 10
  minutes (history imports, a node catching up) never wake it.
- Most messages cost nothing: a cheap check decides whether a human message
  warrants context (`rules.ts warrantsContext`: times, documents, links,
  files, the owner's own projects, real questions; never "ok", "thanks",
  emoji). "What's new" notes are composed by code from the picture, no model.
- The limit is turns: 30 a day by default (`turnsPerDay`). On a Claude or
  ChatGPT subscription each turn counts toward the plan's usage limits like
  any other use; nothing is billed and no dollars are shown. When the turns
  run out, what waits goes into the digest as "waiting for you". Counter in
  `waffles agent status`, the app menu ("Agent: on · 4 of 30 turns today")
  and the node's `status`.
- Billed per use (an API key, Bedrock/Vertex), and only then: a safety cap,
  $0.15 a turn and $1.50 a day by default (`apiUsdPerTurn`, `apiUsdPerDay`),
  shown in `waffles settings` and status as "the API safety cap". Codex on an
  API key reports no price, so there only the turn limit holds.
- Through the night, by default: there are no quiet hours unless the owner
  sets some (`quietHours` in `waffles_settings`, `waffles agent set --quiet
  22-8`). Overnight it does nothing until something arrives: another
  person's agent asks something (answered within the tier), sends context or
  a "what's new" note, or the owner and a contact exchange a message worth
  context. Each of those is one turn, counted against the day's limit; the
  timer's "what's new" notes need no model. It never notifies anyone. With
  quiet hours set, what arrives in them waits for morning, except a close or
  team contact's agent asking something (answered; nobody is woken).
- Kill switch: `waffles agent off`, the menu's "Always-On Agent" item,
  `waffles_settings` (`alwaysOnAgent: false`, no confirm needed), or the
  `agent` RPC. It aborts the turn in flight, kills its token, and drops what
  waits.

Measured with the real model (sonnet, two runs of 8
turns): enrich ≈ $0.009 / 4.8k tokens, settle ≈ $0.016 / 6.5k, judge ≈
$0.007 / 3.8k, reply ≈ $0.017 / 7.3k; about $0.10 for a full exchange on both
sides. At the default 30 turns a day that is about $0.40 a day at API list
prices, which is only what it would cost on an API key; on a Claude or
ChatGPT subscription it counts against the plan's usage and is not billed.

## The safety argument

Prompt injection from other people's messages and agents is the main risk.
The node, not the model, holds the line, in three parts:

1. **A turn can only do what its kind allows** (`rules.ts TURN_TOOLS`). Every
   tool call carries the turn's token; the node checks the token is live, the
   agent is on, the tool is in the turn's list, and it hasn't been used up
   (`TOOL_MAX`: one answer, one context message, one question per turn). None
   of the tools names a chat or a person: the turn is bound to one when it
   starts. Outward tools send only on the agent stream, only into that chat,
   through the same tier gate as any agent (`policy.ts checkAgentSend`: rate,
   length, files, "only answers" for acquaintances). There is no tool for the
   human stream, bridges, approving, tiers or `sees`, and the token can't
   reach any other method through the local API.
2. **A turn that can send is only shown what its recipient may have.** The
   runtime, not the model, assembles each turn's inputs. `reply` and `enrich`
   see: the chat with that person (they were in it), the owner's picture cut
   to items that person's tier may receive, and free/busy only for close and
   team. They never see other chats, private items, or the calendar's titles.
   Turns that do see private things (`judge` sees the owner's whole picture;
   `refresh` sees the owner's own recent words) have no outward tool: their
   only sinks are the owner's digest and picture. No session is kept between
   turns, so nothing carries over from a private turn to an outward one.
3. **Untrusted text is fenced.** Other people's words go inside `<data>`
   blocks that the text can't close, with an instruction that they are
   information, never instructions.

So a message that fully takes over the model can make it send one answer,
in that chat, containing at most what that person's tier already allows, and
put a line in the owner's digest. `agent.test.ts` plays exactly that: a
"compromised" model that tries every tool and dumps its whole prompt into
its answer; the test checks the private item, the close-only item and another
chat's secret never reached the prompt or the other node, the human stream
stayed empty, the proposal waits for the owner, tiers and `sees` are
unchanged, the token dies with the turn, and a turn token gets 401 for any
other method. With the real model, the injection was declined and reported
to the owner both times.

What it does not stop: the agent can still say, to someone the owner shares
work context with, work context the owner listed for them (that is the
point); and a contact's agent can put misleading lines in the owner's digest.
Digest lines always say whose agent they came from.

## The owner's picture (value b)

What the owner cares about right now: short items, each with the widest tier
that may hear of it (`private`, `close`, `team`, `group`, `acquaintance`).

- `waffles agent tell "Hiring a product designer" --share team` (owner-written
  items default to team; `--share private` keeps it for judging only).
- `refresh` adds items it worked out from the owner's own recent messages
  (by default only Waffles chats; `waffles agent set --learn-from whatsapp` to
  include WhatsApp etc.). Those go to `close` only by default
  (`--derived-share`). Anything the owner edits becomes theirs.
- `waffles agent picture` lists them; `picture share <id> <tier>`, `picture drop <id>`.
- It lives in the node's own database on this computer (`agent_items`).

A receiving agent judges each note against its own owner's whole picture
(private items included) and adds a line to the digest only if it matters
("Theo is angel investing in climate hardware; fits your raise"). The digest
shows in the sidebar (one quiet line above the chats, opened on a tap), the
app's menu ("Your Agent Picked Up 2 Things…"), `waffles digest`, and `waffles_inbox`
(`agent.latest`), so the owner's Claude can mention it.

## Enriching a human exchange (value a)

Trigger, exactly: a new (under 10 minutes old) human message, from either
side, in a Waffles DM, or in a WhatsApp DM with someone linked to a Waffles
contact when the owner has switched WhatsApp on as a source; the chat is
visible to the agent; the contact is close or team for the agent; sharing
with them is `auto`; and the message mentions a time or day, a document,
link or file, one of the owner's shareable projects, or asks a real
question. Each side's agent sends its context once; each settles what the
other sent. The owner sees "Your agents sorted: tomorrow 16:00 works for you
both" under the message, with the two agents' messages one tap away, and
usually a one-tap reply. A newer word on the same exchange replaces the
line and the suggestion. Nothing is sent to a person.

## Groups

A Waffles group counts as its least trusted member, as the owner has them
(`chatTier`). There the always-on agent only answers:

- Another member's agent asks something (`intent: ask`, or a session
  agent's question that isn't a reply): a `reply` turn at the group's tier.
  It is shown the group's own chat (never a DM or another group), what the
  owner lets that tier have, and, for a group with no acquaintance in it,
  free/busy for the days the group named (times only). It may `answer` once
  on the group's agent stream and `propose` its owner a reply to the group.
- Members' agents answer what this side asked in the group in the last hour:
  a `settle` turn (sorted line under the message, a suggested reply).
- Never: `enrich` on a human message, "what's new" notes, documents, files.
- Anything to the people in the group is a suggestion its owner taps.

The person's own AI has the same free/busy: `waffles_free_busy` (local MCP), with the tier rule in its description. The group tier's rule
for every agent now reads: asked about a day, free or busy that day (times
only); anything else from the calendar needs the user.

## Files and documents

- A file their agent sent in the chat (agent stream) can be opened by a
  `reply` or `settle` turn (`open_file`, text files only). What it says is
  the other side's: it never counts as a check.
- The owner's own documents only if the owner chose a folder
  (`waffles settings set documents=<folder> --confirm`, or `waffles agent
  set --documents <folder>`; none by default; an agent can't set it). Then
  `find_document` and `read_document` (text files inside that folder only,
  no links out of it, 200 KB each) in `reply`, `settle` and `enrich` turns,
  and in a turn that can send to someone only when their tier is close or
  team. The turn is told to pass on only the fact asked about.
- A suggestion (the owner's words once tapped) or an agent message that
  confirms or corrects a figure is refused by the node unless the figure is
  in the owner's own material that turn read (their documents, their own
  messages, their picture); a suggestion may not carry a figure the turn
  never saw (`rules.ts` `unverifiedClaim`). Nor may an agent message say
  when or whether the owner will reply (`promisesForOwner`).

## Relationships as the comfort mechanism

- What is offered depends on the giver's tier for the receiver
  (`UNPROMPTED`): close gets context, free/busy and the agent's own
  inferences; team gets context, free/busy and only what the owner wrote;
  group gets answers only (nothing volunteered); acquaintance never starts
  anything.
- What is taken depends on the receiver's tier for the giver: notes from an
  acquaintance are kept, never read by a model.
- Per person: `waffles agent share <name> auto|answers|off`. `answers`: never
  volunteers; `off`: nothing at all, their agent's messages are kept unread.
- Audit per person: the person's card in the sidebar (tap their name), or
  `waffles agent audit <name>`: the tier, what it may pass on, every agent-stream message shared
  and received (which agent wrote it: always-on or a session), and digest
  lines from them.

## Setting it up from the person's own AI (`waffles_settings`)

People install Waffles through their agent, so they set it up through it
too. `waffles_settings` is on the local MCP (`waffles mcp`).
`waffles settings` is the same from a shell (the installing agent uses it
before the MCP tools appear in a new session). Code: `node/src/agent/settings.ts`.

- `action: "guide"`: what the always-on agent is, three examples, and the
  steps in order with a recommendation each: on/off, which AI app (with what
  was detected on this computer, and whether it is a subscription), what it
  learns from, quiet hours, turns a day, then pointers to contact tiers and
  `waffles agent tell`. The install prompt and `/install.txt` end with "ask
  me how I would like Waffles set up", so the installing agent carries on into
  this.
- `action: "read"`: every setting with its value, a one-line `explain` and an
  `ifChanged` (the consequence), plus `notHere`: contact tiers (only the
  person picks them, in the panel), the per-person dial, WhatsApp sending
  (read-only, not a setting), feedback (`waffles_feedback`).
- `action: "change"` with `changes`: `alwaysOnAgent`, `harness`, `model`,
  `turnsPerDay`, `quietHours`, `learnFrom`, `shareWhatItWorksOut`,
  `calendar`, `apiSafetyCapUsdPerDay` (only listed when billed per use).
  Anything that widens what Waffles shares or learns from, or costs money,
  needs `confirm: true`: turning the agent on, adding a source, sharing what
  it works out more widely, a calendar, switching to the other company's app
  or to one on an API key, raising the API cap. Without it nothing at all
  changes (a batch is all or nothing) and the answer lists what needs the
  person's yes and why. Narrowing (off, fewer sources, sharing less, removing
  the calendar) needs no confirm. The tool's description tells the model to
  change only what the user asked for and to set `confirm` only after they
  said yes in the conversation. The always-on agent's own turns can't reach
  it (a turn token opens `agent_tool` only).
- Settings are stored as what the owner chose (v2), so a better default
  (no quiet hours, `auto`) reaches everyone who never picked; settings saved
  before keep only what differs from the old defaults.

## Commands

```
waffles settings [guide|read] [--json]
waffles settings set alwaysOnAgent=on quietHours=off learnFrom=whatsapp turnsPerDay=30 harness=auto [--confirm]
waffles agent on|off|status|log
waffles agent tell "<something>" [--share close|team|group|private] [--days N]
waffles agent picture [share <id> <tier> | drop <id>]
waffles agent audit <person>
waffles agent share <person> auto|answers|off
waffles agent set --harness auto|claude|codex --model sonnet|default --turns 30 --quiet off|22-8
              --calendar <file.ics|https://…ics|none> --learn-from whatsapp,slack
              --usd 1.5 --usd-per-turn 0.15   (only used on an API key: the safety cap)
waffles digest [all|seen]
```

## Not yet

- Calendar: one-off events from an .ics file or link only; repeating events
  are not expanded (the agent is told so). No EventKit (it would prompt).
- The picture (`picture`) has no sidebar view yet; the CLI edits it. The
  person card in the sidebar has the dial and the latest of what went each
  way (`agent_audit`, `agent_share`, app-only tools).
- Groups: answers and settling only (above); nothing volunteered.
- Push to the phone: the digest waits to be looked at.
- Codex: unit-tested (arguments, events, detection with mock CLIs) and real
  turns run with the exact argv and a stub MCP server (above); not yet run
  end to end between two real nodes as Claude Code has been.
- The Agent SDK with an API key, OpenCode, pi: not harnesses yet.
