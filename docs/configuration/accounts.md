---
title: 'Accounts and failover'
description: 'Run several Claude logins side by side, and keep a task moving when one runs out of usage.'
sidebar:
  order: 3
---

## Multiple Claude Code accounts

Declare account names once and the plugin expands them into separate opencode providers:

```json
{
  "plugin": ["@khalilgharbaoui/opencode-claude-code-plugin"],
  "provider": {
    "claude-code": {
      "options": {
        "accounts": ["personal", "work"]
      }
    }
  }
}
```

`default` is always implicit, so the config above creates:

| Provider ID | Display name | Claude config dir |
|---|---|---|
| `claude-code-default` | `Claude Code (Default, Max 20x)` | normal `~/.claude` |
| `claude-code-personal` | `Claude Code (Personal, Pro)` | `~/.claude-personal` |
| `claude-code-work` | `Claude Code (Work)` | `~/.claude-work` |

### The plan tier in the picker

The display name carries each account's plan when the plugin can read it: `Max 20x`, `Max 5x`, `Max`, `Pro`, `Team` or `Enterprise`. It is read from `<config dir>/.claude.json`, which Claude Code writes beside its login, and derived the way the CLI derives it: `organizationType` for the plan and `organizationRateLimitTier` for the 5x/20x split. No token is read, nothing is spawned and no request is made, and nothing else from that file is ever displayed or logged.

An account whose file is missing, unreadable, half-written, or whose plan the plugin does not recognise gets no suffix at all, like `Work` above. There is no option for this: it adds no behaviour, only a word.

Non-default accounts use `CLAUDE_CONFIG_DIR` so auth/session state stays isolated per account. On macOS and Linux that happens through a small generated wrapper script; on Windows the plugin sets the variable on the spawn itself and runs `claude` directly, which is the same contract without a script (see [how the CLI is started on Windows](../internals/scratch-files-and-security.md#how-the-cli-is-started-on-windows)). Shared capability files and folders are linked from `~/.claude` into each account dir when present:

```text
CLAUDE.md
rules/
settings.json
skills/
agents/
commands/
plugins/
```

The two instruction items matter most on Claude Code 2.1.347 and later, which no longer loads `~/.claude/CLAUDE.md` or `~/.claude/rules` for a spawn with `CLAUDE_CONFIG_DIR` set, only the copies in the account's own config dir. The links are what keep your personal instructions in every account. An account dir that already has its own `CLAUDE.md` or `rules/` keeps it, and `~/.claude`'s is then not loaded for that account.

Directories are linked, so an edit in `~/.claude` is seen by every account. Files are linked too wherever the filesystem allows it; on Windows a file link needs Developer Mode or an elevated process, so the plugin falls back to a hard link and, failing that, to a copy, which it warns about because a copy does not follow later edits. Anything that cannot be linked at all is skipped with a warning and costs the other capabilities nothing.

Identity/session state is not shared.

Login each account once:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-personal" claude auth login
CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude auth login
```

The account model IDs are internally suffixed, for example `claude-sonnet-4-6@work`, so long-lived Claude subprocess sessions do not collide across accounts. The suffix is stripped before `claude --model` is called: by the wrapper script on macOS and Linux, by the plugin itself on Windows.

### Usage before the limit

Claude Code reports how much of a usage window an account has used whenever its view of the limits changes. The plugin keeps the last reading for every account and every window (the 5-hour one, the 7-day one, and so on), so you hear about a window filling up **before** it runs out, not at the wall. This works with one account too, where the account is called `default`.

When a served turn's reading crosses one of `usageWarnThresholds` (by default 50, 75, 90 and 95 percent), the turn ends with one line after Claude's answer:

```text
▌ **usage:** the Claude account "work" has used 76% of the 5-hour window,
which resets at 2026-10-17 18:00.
```

- Each threshold is said **once per account per window**: not again on the next turn, not by another opencode session on the same account, and not after an opencode restart. Once the window resets, its thresholds can be said again.
- The reset time is in your own time zone, to the minute.
- Never on a `/compact` turn (its text becomes the stored summary) or in a subagent's session (its reply can become the parent's `task` result). A crossing those turns could not announce is said by the next ordinary turn on that account.
- The turn is not changed: it was served, and it finishes as served.
- `"usageWarnThresholds": []` turns the notes off. The readings are still kept for the sidebar and the doctor.

**Switching before the wall.** At `usageSwitchAt` (default 90 percent) the plugin acts on it, when another account in the same [account group](#account-groups) is configured and is not itself at that level:

- With [`accountFailover: "auto"`](#automatic-failover), **new turns** move to the other account until the window resets, and the note says so: `New turns move to the "default" account until 2026-10-17 18:00.` It is the same account-wide switch a usage limit makes, so every session on the account follows, and the conversation is carried over the same way. The turn that crossed is not moved.
- With `"ask"` or `"off"`, nothing moves and no form is raised (the form only ever answers a turn that failed): the note ends with `To keep working past the limit, pick a model from the "default" account.`
- `"usageSwitchAt": false` turns the switch off. Like a limit's switch, it is held in memory and an opencode restart forgets it.

**Where you see it.** The [sidebar](../guides/subagents-sidebar.md) shows one line per configured account from its first draw: what is left of the 5-hour window (`work · 5h 24% left · resets 18:00`, the reset time in its own colour), with the 7-day window under it whenever it has a current reading, the weekly window of the model the viewed session last ran when Claude Code reports one (`7d opus`, `7d sonnet`), and any other window that is refused or nearly spent; or the account's plan tier and `no reading yet` until its first turn reports (`home · Max 20x · no reading yet`). [`/claude-code-doctor`](../guides/doctor.md) lists every reading with the thresholds already announced. With [opencode-quota](https://github.com/slkiser/opencode-quota) installed, every account's windows also show up there, beside your other providers.

**In opencode-quota.** opencode-quota shows a **Claude Code** group in its sidebar, status line, `/quota`, Desktop, CLI and export, with nothing to configure on either side. It needs opencode-quota 6.5.0 or later, the first version that reads external sources. Installing it is the opt-in: the plugin publishes only into the folder opencode-quota creates, so without opencode-quota nothing is written, which is why `publishToOpencodeQuota` is on by default.

- Accounts are listed by name, `default` included: `Claude Code (Eng)`, without the plan tier.
- Every window gets its own row of what is left: `5h`, `Weekly`, `Opus weekly`, `Sonnet weekly`, `Extra weekly`, `Extra`, and `Usage limit` for a limit reply from the interactive transport.
- `Extra weekly`, the 7-day window counted with extra usage, shows only while it matters, as in the sidebar: refused, paid from extra usage, or at 75% used or more. The first reading below that removes it.
- A window Claude Code refused, or is serving from paid [extra usage](#extra-usage), shows 0% left. A window reported without a number (the sidebar's `ok`) has no row, so an account with no reading yet, or none with a number, is not listed.
- A row goes away at its window's reset. A limit reply with no reset time goes 5 hours after it arrived.
- Quota marks the account behind the session's model: Eng's rows while a `claude-code-eng` model runs, or Default's rows for any `claude-code` model when no `accounts` are configured.
- The `default` account can show twice: here, and in Quota's own Anthropic group, which can read the same Claude Code login. That group is Quota's, and the plugin leaves it alone.

The plugin writes the readings as `claude-code.json` into opencode-quota's sources folder, `opencode/opencode-quota/sources` under `$XDG_STATE_HOME` (or `~/.local/state`), at every opencode start and a quarter of a second after every new reading. opencode-quota creates that folder when it runs. While the folder does not exist the plugin writes nothing, and it never creates the folder itself. The file holds account names, window labels, percentages and times, and nothing else.

The plugin never writes over a `claude-code.json` it did not write. If you, a script or another plugin already publish one (opencode-quota's own docs use that name in their example), that file stays as it is and the plugin's group does not appear until you remove it.

To stop the writes, set `publishToOpencodeQuota` to `false`. The file is removed at the next opencode start, and the group goes with it:

```json
{
  "provider": {
    "claude-code": {
      "options": { "publishToOpencodeQuota": false }
    }
  }
}
```

Put it in your global config (`~/.config/opencode/opencode.json`), not a project's. Every opencode process on the machine shares the one file, and each process follows its own config: with different settings per project, a start with the option off removes the file, and the next start or reading in a process with it on writes it back.

To keep the file written but hide the group, add `"ext-claude-code"` to `providers.off` in opencode-quota's own `settings.jsonc`.

**Limits.** Every reading Claude Code sends carries every window's own number (the 5-hour and 7-day ones, and the extra-usage one where the account has it), and it sends one whenever a window's rounded percentage moves, so the readings follow an account turn by turn. They come only from turns this machine runs: use on claude.ai or another machine shows up with the account's next turn here. The per-window numbers are an internal field of Claude Code's (present in 2.1.288 and 2.1.293); a Claude Code without them reports an account with headroom without a number, which the sidebar shows as `ok` and which never counts as zero. The [interactive transport](../guides/interactive-transport.md) gets no reading at all: the only thing it records is a limit reply, which the sidebar shows as `limited` with the reset Claude Code named.

The readings live in `$XDG_STATE_HOME/opencode-claude-code-plugin/account-usage.json` (`0600`): account names, window names, numbers and times, nothing else.

### Before a login ends

A claude.ai login does not last forever: Claude Code renews the short-lived access token on its own, but the login behind it ends on a date fixed when you signed in, and after that every turn on the account fails until you log in again. Claude Code 2.1.318 and later put that date on every answer, so the plugin keeps it per account and tells you **before** the day comes. This works with one account too, where the account is called `default`.

When the date is within `loginExpiryWarnDays` (default 10 days), the next served turn on that account ends with one line after Claude's answer:

```text
▌ **login:** the Claude account "work" stays signed in until about 2026-11-19 09:39,
in 9 days, and the login can end up to 3 days sooner. Log in again with
`CLAUDE_CONFIG_DIR=~/.claude-work claude auth login` before then, so no turn fails on it.
```

- It is said **once per login**: not again on the next turn, from another opencode session, or after a restart. Logging in again gives a new date, which is warned about in its turn.
- Inside the last 3 days it says the account can be signed out any day now, and once the date has passed it says the next turn may be refused.
- Why 10 days: the date is Claude Code's own, either the server's or a 30-day estimate from sign-in, and Claude Code says the real end can be up to 3 days sooner. Ten days out leaves at least a week either way, and it is the same point at which Claude Code's own `claude -p` text output starts warning.
- Never on a `/compact` turn, a `doGenerate` call or a subagent's session, and never on a failed turn. A login those turns could not announce is said by the next ordinary turn on that account.
- `"loginExpiryWarnDays": false` (or `0`) turns the line and the sidebar's login line off. The date is still kept for the doctor.

**Where you see it.** The [sidebar](../guides/subagents-sidebar.md) adds a line under the account inside the same window (`login ends by 11-19 09:39`, the date in the warning colour, or `login may have ended` once it has passed), and [`/claude-code-doctor`](../guides/doctor.md) lists every account's date with how long it leaves.

**Limits.** Only a stored claude.ai login has a date: an API key, a token from the environment (`claude setup-token`) and other providers report none, and neither does a Claude Code before 2.1.318, so for those nothing changes. Claude Code does not ask the server, so a login revoked early still shows its date. The [interactive transport](../guides/interactive-transport.md) has no answer frame to read it from. The date is stored beside the usage readings in `account-usage.json`; it is a date, never a token.

### API credit left on an API-key account

Max, Ultra and Team plans include monthly Claude API credits (Max $100, Ultra $200, Team $20 or $100 per seat pooled up to $500), claimed into one Claude Console organization. They arrive each billing cycle shortly after the plan payment, are spent before any credits you bought, and expire at the cycle's end ([Anthropic's page](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers)). If one of your accounts logs in with an API key from that organization, the plugin can show under that account in the sidebar what it spent, and what is left once you say how much there was:

```text
api · $72.36 of $100 left · resets 01-03
```

It is off unless you turn it on, per account:

```json
{
  "provider": {
    "claude-code": {
      "options": {
        "accounts": ["work", "api"],
        "apiCredits": {
          "api": {
            "grantUsd": 100,
            "renewalDay": 3,
            "consoleBalanceUsd": 72.36,
            "consoleBalanceAt": "2026-12-23T03:41:00+01:00"
          }
        }
      }
    }
  }
}
```

**The plugin never assumes what credit you have.** No Claude Code file and no Anthropic endpoint says how much there is or when it renews, so it shows what is *left* only from what you set, and otherwise only what it counted as *spent*. Read the values off the Billing page of the [Claude Console](https://platform.claude.com), for the organization that holds the credit:

- `consoleBalanceUsd` is the remaining balance, and `consoleBalanceAt` the time you read it (ISO 8601 with an offset, or epoch milliseconds). Set both or neither. Read it while nothing is running on the account: a call in progress at that moment may be missing from the balance or counted twice.
- `grantUsd` is the total credit, in dollars.
- `renewalDay` is the day of the month of its "Expires on" date, 1 to 31 (a credit that expires on 2027-01-03 has `"renewalDay": 3`; a day past a month's end is that month's last day).

What the line says depends on which of them you set:

| You set | The line |
|---|---|
| a balance and a renewal day | `$72.36 left · resets 01-03`, or `$72.36 of $100 left · resets 01-03` with `grantUsd` too: the balance minus the calls made after you read it, until the renewal day |
| a balance and no renewal day | `$72.36 left · balance 3d old`: counted down for as long as you leave it, with the balance's age, in the warning colour from 30 days |
| `grantUsd` and `renewalDay`, with no balance read since the last renewal | `$100.00 left · unconfirmed`: your grant minus the calls since that day. Nothing tells the plugin that the new credit arrived, so it says so until you set a newer balance |
| anything else, `"api": {}` and `"api": true` included | `$27.65 spent this month (UTC)`: what it counted in this calendar month in UTC, the month the Console's own spend limits use. No amount left, and no reset date |

After each renewal, read the balance again and update the two balance settings. An account whose settings relied on an earlier version filling in the grant or the renewal day keeps working and shows the spent line until you set them.

The account must log in with an API key. Once Claude Code reports a claude.ai login (or no credential) on it, the line goes and the doctor says why. On an install with no `accounts`, the one account is called `default`.

**How it is counted.** Every API call Claude Code makes is written into the account's own session transcripts (`~/.claude-api/projects/` for an account called `api`). The plugin reads them, counts each call once, and prices it at the list price of the model that served it (the same price Claude Code's own cost figure uses). It reads once at startup, about every 30 seconds while a turn runs on the account, and a second after each turn, only the part of each file it has not read yet. A renewal is local midnight on the renewal day; Anthropic grants the credit shortly after the plan payment that day, so a balance read later that day is the exact start.

**The Console has the last word.** The plugin's count stays close to it but is not the bill: on 23 Dec 2026 it counted $27.03 spent where the Console said $27.65.

**Limits.**

- Only calls this machine's transcripts hold are counted: use of the same API key from another machine, a script or the Console's playground is not. Calls Claude Code writes no transcript for (a `/btw` side question, a lean title or generate call) are not counted either. Claude Code deletes transcripts after 30 days by default, so set a balance newer than that.
- A model the plugin cannot price makes the amount a bound: `≤$95.47 of $100 left`, `≥$27.65 spent this month`, and the doctor names how many calls were unpriced.
- When you switch accounts, the conversation's transcript is copied into the account you switch to (see [Switching account by hand](#switching-account-by-hand)). The plugin notes when it made each copy, and the calls the copy brought are not counted: they ran on the other account. **Copies made before v0.86.0 have no such note**, and their earlier calls are counted as this account's while they fall in the period counted. If you switched a conversation into this account this month, set a Console balance to start clean. The same goes for conversations switched in by an opencode window still running an older version of the plugin.
- Give the API key its own account: everything in the account's transcripts is counted as API spend.
- Which balance Anthropic draws a call from is Anthropic's decision. Its page lists the Agent SDK as covered and Claude Code itself as not; in the case measured above, the Console balance moved with the plugin's calls.

**Where you see it.** The sidebar line replaces the account's `no reading yet`, and gives up words to fit the row (`api · $72.36 of $100 left · 01-03`). An amount left is in the success colour, the warning colour from 75% of the grant spent, and the error colour once nothing is left (`$3.20 over $100`). [`/claude-code-doctor`](../guides/doctor.md) lists the figure, the period and the calls it counts, what you set, what to set when it cannot say what is left, and why a line is not shown. The figure lives in `$XDG_STATE_HOME/opencode-claude-code-plugin/api-credit.v2.json` (`0600`): account names, amounts, counts and dates. The notes on copies are in `carried-transcripts/` beside it, one small file per copy that holds a time and nothing else; they are removed after 180 days.

### Extra usage

A claude.ai plan can have **extra usage** switched on: once a usage window is spent, Claude Code keeps answering and the requests are paid from the account's monthly extra-usage budget. Claude Code says so on the turn itself (its report reads `rejected` with `isUsingOverage: true`), and the plugin records the account as **on extra usage until the window resets**, never as refused:

- The turn is answered as usual. No `▌ **usage limit:**` line, no "rejected this request" in the log.
- The sidebar shows the window as `5h extra usage` in the warning colour instead of a percentage.
- [Automatic failover](#automatic-failover) and the [switch before the wall](#usage-before-the-limit) never move work **onto** an account on extra usage, and the [cache keepalive](./budgets.md#keeping-an-idle-conversations-cache-warm-cachekeepalive) does not ping one, because every request there costs money.

**The amount, in the sidebar** (`showExtraUsage`, off by default). With it on, the sidebar adds a line under each claude.ai account:

```text
appical · 5h extra usage · 18:00
          extra €147.29 of €300 · in use
default · 5h 64% left · resets 21:10
          extra usage off
```

The figures are read from the endpoint Claude Code's own `/usage` panel reads, in the account's own currency, exactly; `in use` means Claude Code is paying from it right now, and `limit reached` (in the error colour) that the month's budget is spent. The endpoint names no date the monthly budget renews, so none is shown. Each read uses the account's own claude.ai login, from the macOS Keychain (else `.credentials.json` in its config dir): the token is used for that one request and dropped, never logged or stored, and an expired token is **not** refreshed, because refreshing would rotate the login under Claude Code; the reading waits for Claude Code's next turn on the account to renew it. An API-key login has no extra usage and gets no line, and once a turn on that account shows the key it is not read at all; what it has left of its API credit is [its own line](#api-credit-left-on-an-api-key-account), and both show at once when you have both kinds of account.

**When the endpoint refuses.** The endpoint rate-limits, so reads are shared by every opencode window on the machine: each account is read at most once per interval, and once a minute after a paid turn, whichever window gets there first, and a refusal is recorded for all of them. A refusal that says nothing about the account (too many requests, a server error, a timeout, an expired login) keeps the last figure and waits before the next read: one interval, doubling with each refusal in a row up to an hour, or longer when the answer's `retry-after` asks for longer (up to six hours). A figure no read has replaced for two intervals is drawn muted with the time it was read:

```text
appical · 5h extra usage · 18:00
          extra €147.29 · as of 00:26
```

A figure older than 12 hours leaves the sidebar. A refusal that does say something about the account (no claude.ai login, a 401 or 403) removes the line; no login is checked again after six hours, or sooner once a turn on the account shows one. Turning `showExtraUsage` off removes every line at the next start. [`/claude-code-doctor`](../guides/doctor.md) lists every reading, when each account was last read, the last refusal and when the next read may happen.

### Asking before extra usage

`extraUsageAsk` (off by default) puts a question in front of a new message when its account is on extra usage, before anything is sent:

> The Claude account "appical" has used its plan's five-hour usage and is running on paid extra usage until 2026-12-12 18:00 (€147.29 of €300 spent this month). Nothing has been sent yet. Keep paying, move this conversation, or stop?

- **`continue`** sends the message there, and the plugin does not ask about that account again until the window resets, in any session, after a restart too.
- **Another account** moves the conversation there until the window resets, carried across exactly as the [switch form](#account-failover) carries it, and sends your message there as you wrote it.
- **`stop`**, a dismissed form or any other answer sends nothing and ends with one `▌ **extra usage:**` line. It is not remembered: your next message asks again.

`true` asks about every account; a list (`["appical"]`) about those only. It asks only before a message you typed into a top-level session (a subagent follows its parent's choice) and only where opencode offers its `question` tool. The turn that first crosses into extra usage cannot be stopped, because Claude Code's report arrives with that turn's own request; [`usageSwitchAt`](#usage-before-the-limit) makes that rare by moving work off an account before its window runs out.

### Who paid for a turn

With `turnStats` and `turnStatsPayer` on, the per-turn footer names what paid after the cost: `$0.0421 (plan usage)`, `(extra usage)` or `(API credits)`. An API key is API credits whatever else is true; a claude.ai login is extra usage while Claude Code serves the account on it, and plan usage otherwise. The interactive transport reports no credential, so its footer names a payer only on extra usage. The payer is read off the login, so `(API credits)` appears on an API-key account whether or not [`apiCredits`](#api-credit-left-on-an-api-key-account) shows its balance.

### When an account runs out of usage

By default the turn ends with one line in the conversation and nothing else:

```text
▌ **usage limit:** the Claude account "work" is out of usage in the 5-hour window,
which resets at 2026-09-20 20:00. Pick a model from the "personal" or "default"
account and resend your message, or wait for the window to reset.
```

The reset time is in **your** time zone, to the minute, and is left out when Claude Code did not report one. With no other account configured the second half instead reads *"Wait for the window to reset, or enable extra usage on the account."* You get this line on every limited turn, not just the first one in an opencode session.

The turn also **finishes as an error**, not as a reply. Nothing was served, so filing it as a (very short) answer was wrong: opencode's own retry and failure handling never ran, and the account-block case below has always finished this way. A `doGenerate` caller (opencode does not use one today) gets the same error finish, `usage_limit`, with no line, since its text is a return value.

The account the line names is the one the turn actually ran on. That is the provider's own account, unless an earlier failover moved this conversation to another one: then it is that other account, and it is never offered as somewhere to go.

Nothing moves on its own unless you opt into [automatic failover](#automatic-failover): switching account means picking a model from another account's provider in opencode's model list and sending your message again. That carries the conversation across too, exactly as the [failover switch](#account-failover) below does: see [switching account by hand](#switching-account-by-hand).

### Switching account by hand

Picking a model under another account's provider in the same opencode session continues the conversation on that account rather than starting over. It is the same mechanism the failover switch uses: the Claude transcript is copied into the other account's `CLAUDE_CONFIG_DIR` and resumed there with `--resume`, so nothing is re-sent and nothing is paid for twice. It works on both transports, in either direction, and it composes with a model or reasoning-effort change in the same step.

What it needs, and what it refuses:

- It is the **same opencode session**, same working directory, same agent. A different opencode session continuing the same content is a fork, which is [`forkSessions`](./options.md) and is off by default.
- The thread in front of the plugin has to be the conversation that account was last asked to continue, plus Claude's own reply. An edit, a revert or an opencode compaction in between falls back to the replay.
- The other account's transcript has to still be on disk, and nothing may be writing to it.
- `"crossAccountResume": false` turns the copy off, and the switch replays the thread as text, which is what every by-hand switch did before.
- Claude Code 2.1.341 began rolling out a refusal to continue another account's session in `claude -p`. A resume of a carried conversation tells Claude Code it may continue (`--allow-account-switch`), so that refusal never stops a switch the plugin has already allowed; see [account failover](#account-failover).

Which of the two happened is one NOTICE line in the log: `continuing this conversation's claude session under the new model or effort instead of replaying it`, or `replaying the conversation as text: no claude session was available to continue` with the reason it refused on.

Measured live on opencode 1.x and opencode 2.x (2026-10-08 on 2.0.22): one session, a turn on the default account, then a turn on the second account's provider, which resumed the first account's Claude session id after the transcript was copied into its config dir. Switching back resumed it again, taking a fresh id because the first account's own path still held the older copy it left behind, and it was the longer copy (the one the second account had been writing) that came home.

If the two accounts are not meant to see each other's work, name them into separate [account groups](#account-groups).

### Account groups

**Off unless set.** `accountGroups` says which accounts may see each other's conversations. It is a map from an account name to a group name; every account you do not name, `default` included, is in one implicit group, so naming the one account that has to stay apart is the whole configuration:

```json
{
  "provider": {
    "claude-code": {
      "options": {
        "accounts": ["work", "hobby"],
        "accountGroups": { "work": "work" }
      }
    }
  }
}
```

That puts `work` in the group `work`, and `hobby` and `default` together in the implicit `default` group. With it set, the plugin only ever moves a conversation between accounts in the same group, which covers every way a conversation could move: the by-hand switch above, the account-switch form, the automatic switch, the override either one sets, and `crossAccountResume`.

A switch across groups sends the other account **nothing at all**: not the Claude transcript, and not a text replay of the thread either, because the replay is the same history by another route. The turn there starts fresh with only your latest message, and says so once:

```text
▌ **account group:** this conversation was running on the Claude account "work"
(group "work") and is now on "hobby" (group "default"), so none of it was carried
over: accountGroups keeps a conversation inside one group. This account is starting
fresh and sees only your latest message. The conversation is still on "work"; switch
back to it to continue where you stopped.
```

The note is written once, on the turn that would have sent the thread; the next turn on that account is an ordinary turn. Nothing is destroyed: the conversation is left intact on the account it was on, the transcript is not deleted, and switching back continues it where it stopped.

Switching **back** is guarded too, and that is the less obvious half. The account you started on still has its own Claude session, so the next turn there is an ordinary turn with nothing to replay, and what would otherwise send it the other group's exchange is the catch-up the plugin writes when a conversation has been running under another session key. Under `accountGroups` that catch-up is withheld: the session continues, and the turn carries only your latest message. The same holds when the thread was edited or undone in between, which normally drops the session and replays the thread as text: across groups the session is still dropped, nothing is replayed, and the note above is what you read.

The switch form offers only accounts in the limited account's own group, the automatic switch moves only to one of them, and with none left either one behaves exactly as a single-account install does (the `▌ **usage limit:**` note, with no "pick a model from ..." sentence). The "or pick a model from ..." half of the account-block note is filtered the same way.

Details worth knowing:

- An account name that is not in `accounts` is a typo, so it is ignored with one WARN rather than silently creating a group that guards nothing. Group names are compared case-insensitively, and so are account names.
- Compaction turns are exempt, as they are from every other account rule, and a child session follows its parent's account as it always did. Under [automatic failover](#automatic-failover) a child session can move itself, which moves its parent with it (the move belongs to the account), and only within the group.
- A subagent's account is chosen in one of two ways, and both stay inside the dispatching account's group. The [subagent dispatch form](subagents.md#choosing-per-dispatch-not-per-file) (`subagentDispatch: "ask"`) only offers accounts in that group, typed `@name` answers included. On opencode 2, [a model named in the conversation](subagents.md#a-model-you-name-in-the-conversation-opencode-2) that sits on another group's account is refused before the dispatch starts. `"subagentDispatchCrossGroup": true`, off by default, lifts both. Once running, a subagent can also be moved by [automatic failover](#automatic-failover), from inside its own turn, and that never leaves the group either.
- The resolved map is shown in the startup block and in `/claude-code-doctor` as `accountGroups`, names only.
- Measured live on opencode 1.x and opencode 2.x (2026-10-08 on 2.0.22): with the two accounts in different groups, the same by-hand switch spawned with no `--resume`, copied no transcript, sent an envelope holding only the latest message, and wrote the note once. The way back (the catch-up and the edited-thread replay above) is covered by a fake-CLI test that drives real turns across both accounts, added after both were found leaking.
- This is a guard on what the **plugin** moves on its own. It is not a permission system: it cannot stop you typing a secret into the other account yourself, and it does not change what either account's Claude Code can read on disk.
- The guard reads which account answered this conversation from the plugin's own session state and from the resume store. With `"resumeAfterRestart": false` **and** an opencode restart in between, this process has never seen the other account and cannot know a switch happened; nothing is carried either way in that case, because the carry reads the same record, so the worst outcome is a replay rather than a leak.

### Account failover

**Opt-in.** Set `"accountFailover": "ask"` and a usage limit ends the turn on opencode's own `question` form instead of that line:

```text
Account limit
The Claude account "work" is out of usage in the five_hour window, which resets at
2026-09-20T18:00:00.000Z. Continue this task on another configured account?
Leaving this unanswered waits, at no cost.

  personal   Run on "personal" until 2026-09-20T18:00:00.000Z. …
  default    Run on "default" until 2026-09-20T18:00:00.000Z. …
  stop       End this turn now and leave the account as it is.
```

Pick an account and the task continues on it **inside the same opencode turn**, with no new message from you. The pick is the consent: nothing moves until you choose, and leaving the form open costs nothing.

This was the default until the round trip was measured end to end against a real five-hour limit (2026-10-03) and found wanting in three ways, two of which are not the plugin's to fix:

- **Typing instead of picking dismisses the form.** opencode treats a new message while a question is open as a dismissal, and that message then runs on the still-limited account, hits the limit again and raises a second form. That is the "I had to send two messages before anything happened" shape.
- **A switch was always a full replay.** That one is fixed: a switch now carries the conversation's Claude transcript to the other account and continues it, and only falls back to the replay when it cannot (see below).
- **Every pick was refused** as `unrecognised answer`, because another plugin in the chain appends a routing tag to tool results. That half is fixed, so the form works again; it stays opt-in because the first two do not go away.

What a pick does, in full:

- **It is sticky for the limited account, not for the session.** A usage limit belongs to the account, so one pick governs every session running on `work`, and subagents follow their parent for free. It lasts until the limit's reset time, or until opencode restarts when the CLI did not report one. Child sessions never show the form themselves.
- **The conversation moves with you.** A Claude conversation is one transcript file under one account's `CLAUDE_CONFIG_DIR`, and Claude Code resumes a copy of that file placed under another account's. So the switch copies the transcript into the target account's own `projects/<encoded cwd>/` and continues it with `--resume`, instead of replaying the whole thread as text. The source file is never moved, emptied or overwritten; the other account keeps its own copy exactly as it was. Set `"crossAccountResume": false` to keep the old replay.

  The first turn after a switch costs more than an ordinary one. Anthropic keeps the prompt cache per organization, so the other account has none of this conversation cached and writes all of it once. On a long conversation that is a few hundred thousand tokens of its usage. Later turns there read from its cache as usual.

  When the copy cannot be made (there is no transcript to carry, or something that is not a plain file sits at the target path), the switch falls back to the replay: a fresh Claude session on the target, the thread rebuilt from opencode's history, and a note telling it to carry on. That costs input tokens on the new account, and anything the CLI held but opencode did not is gone. Which of the two happened is one NOTICE line in the log, `carried this conversation's claude transcript to the other account` or `replaying this conversation as text on the other account` with the reason.

  What was measured (Claude Code 2.1.288) is the file layout: a copied transcript resumes under another config dir with its context intact, the CLI resolves a session by filename, and it appends to the copy without touching the original. On Claude Code 2.1.346 a conversation started on one real login and carried to another was resumed there and its request went out on the second login; that login was at its own limit, so whether its answer kept the context was not seen.

  Claude Code 2.1.341 started rolling out a change that makes `claude -p` stop before continuing another account's session ("Nothing was sent: this session can't continue on your current sign-in"). It did not fire for the plugin's carry when measured on 2.1.346, but the plugin does not wait to find out: every resume of a conversation it carried from another account passes `--allow-account-switch`, Claude Code's own way to continue that session on the current sign-in. That covers the switch itself and every later resume of the same conversation on that account (after its `claude` went idle or crashed, or opencode restarted). The flag is only passed to a Claude Code whose `--help` lists it (2.1.341 and later; 2.1.332 refuses to start with it), never to a conversation that began on the account it runs on, and never to a fresh session or a copy (`--fork-session`), which Claude Code already lets the current sign-in continue. Nothing is carried between accounts that `crossAccountResume: false` or [account groups](#account-groups) keep apart, so nothing is allowed there either.

  The [interactive transport](../guides/interactive-transport.md) cannot take that flag (it works with `--print` only), so a carried resume there gets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` instead, which turns off the TUI's "This session belongs to another account" dialog (Claude Code 2.1.339). A value you set yourself wins. That dialog has not been seen on a plugin spawn yet, so this part is unmeasured.

  The switch is held in memory, so an opencode restart forgets it and the next turn runs on the account the conversation started on again. That turn copies the conversation back from the account it moved to, the same way: the longest copy is the live one, so the original the first switch left behind (which lacks every turn the other account answered) is never resumed in its place. It continues with `--resume`, passing `--allow-account-switch` as for any carried copy, and replays the thread instead when the other account's copy is gone, `"crossAccountResume"` is `false`, or the two accounts are in different [account groups](#account-groups).
- **It says which way the conversation arrived.** The turn that continues on the picked account starts with one `▌ **account failover:**` line naming the account that failed and the one it moved to, and ending either *"The conversation continues where it stopped."* (the transcript was carried) or *"The conversation is replayed into a fresh Claude session there."* (it was not). For an account that could not serve, the line names the reason instead of *"is out of usage"*.
- **After an earlier move, it names the account that failed.** When an earlier pick already moved the conversation from `work` to `personal` and `personal` then runs out too, the form says `personal` is out of usage and offers neither `personal` nor `work` (still out). Picking another account moves the conversation on from there.
- **Per-profile MCP servers do not come along.** A server configured only in the limited account's Claude profile is simply absent on the target.
- **`stop`, dismissing the form, or any answer that is not one of the offered accounts** ends the turn the way a limited turn ends without the form.

Only three things count as "out of usage", for the note, the form and the automatic switch alike: a `rate_limit_event` the CLI marked `rejected`, the CLI's own limit reply (an API-error reply of kind `rate_limit`, which is the only signal the interactive transport gets), and the two known account-limit error texts (`Third-party apps now draw from your extra usage…`, `You've hit your individual spend limit`). A generic 4xx, a timeout or a bad flag never does, deliberately: a transient failure must not quietly move where your usage is billed.

The form and the switch are both measured live on opencode 1.x and opencode 2.x (2026-10-07): the form renders, the pick is understood, and the next `claude` runs on the account you chose with the account marker stripped off the model name. On opencode 2 the form is one of its own `Form` surfaces rather than a question, which changes nothing you do: pick an option as usual.

The form works on both transports: on the [interactive transport](../guides/interactive-transport.md) a switch closes the limited account's TUI and starts the other account's, carrying the transcript (or replaying the thread) into it exactly as on headless, since the TUI reads and writes the same transcript file. It is not available on compaction turns, or in a child session, which follows its parent's account for free. The note is written on every limited turn except a compaction turn, which [fails outright instead](../guides/compaction-and-thinking.md#when-compaction-hits-a-usage-limit).

### Automatic failover

**Opt-in.** Set `"accountFailover": "auto"` and a limited turn moves to another configured account on its own, **inside the same opencode turn**, with no form and no new message from you. The answer you get is the other account's answer to the same request, under one note saying what happened:

```text
▌ **account failover:** "work" is out of usage, so this turn moved to "personal"
automatically and stays there until 2026-09-20T18:00:00.000Z. The conversation
continues where it stopped.
```

`"auto"` is the switch a pick in the [form](#account-failover) makes, made for you, so everything that section says about the override, the transcript carry and the replay holds here too. What is particular to it:

- **What moves it.** Exactly what opens the form, and only on a turn that failed: a usage limit (the three signals above) or an [account that cannot serve](#an-account-that-cannot-serve-at-all) (expired login, hold, verification, billing). A turn that was served stays where it is, even if a limit event arrived during it. A generic error, a timeout or a server error never moves anything, and a healthy turn never rotates between accounts.
- **Where it goes.** The next account in configured order, which is `default` first and then `accounts` as you wrote them, skipping the account that just failed, every account this request has already tried, every account outside the limited account's [group](#account-groups), and every account the plugin already knows is out: one whose own work it already moved elsewhere (until that move expires), or one whose last limit reported a reset time that is still ahead. Each comes back by itself once that time passes. The choice is made when the failure arrives, so an account that another session found out about while this turn was still running is skipped too. An account the plugin cannot start (its config dir or its wrapper script cannot be written) is skipped the same way, and the turn moves on to the next one; it never runs again on an account it already tried.
- **When nothing is left.** Each account is tried at most once per request, so the walk always ends. When no eligible account is left, the turn finishes as an error with one `▌ **usage limit:**` line naming the last account tried and offering no other, or, for an account that cannot serve, its `▌ **claude account:**` line. Each switch made on the way leaves its own `▌ **account failover:**` line above that. A `doGenerate` caller never gets an answer here either: it gets an error finish (`usage_limit`, or the block's kind). Its text is a return value, so it carries no `▌ **usage limit:**` and no `▌ **account failover:**` line; it holds at most Claude Code's own error text and, when the last account could not serve, that account's `▌ **claude account:**` line with the login command.
- **Sticky, like a pick.** The move is keyed on the account the conversation was on, not the session, so every session on it, subagents included, goes straight to the new account until the reset time the limit reported, or until opencode restarts when none was reported (an account that cannot serve reports none). It is the same override the form sets and expires the same way.
- **Billing.** Moving where the usage is billed is the point of the option: the rest of the turn, and every later turn on that account until the move expires, is billed to the account it moved to. Opting in is the consent; nothing asks again.
- **The conversation.** Carried across with the transcript copy and `--resume` when it can be, replayed into a fresh Claude session when it cannot, exactly as for a pick; the note's last sentence says which. Work the failed account already did in that turn stays done and is not re-run by the plugin. A carried transcript holds it, and the next account is told to continue rather than start over; a replay holds only what opencode has, so anything Claude Code did inside the failed turn is not in it.
- **Where it applies.** Both transports. `doGenerate` callers too; a turn that moved carries no `▌ **account failover:**` line in the returned text. A child session (a subagent) switches itself, because there is no question to put in front of anyone, and its parent then follows through the same override. Never a compaction turn, whose answer is a stored summary and which [fails outright](../guides/compaction-and-thinking.md#when-compaction-hits-a-usage-limit) instead, and never a title request, which the plugin answers without starting `claude` at all (with `titleModel` set it starts one short `claude -p` on whichever account the override points to, and falls back to the synthetic title rather than switching).
- **With a [model fallback chain](./options.md).** An available account is taken first, as with the form; the chain gets a usage limit only when no account is left.
- **Stopping the turn stops the walk**, and so does cancelling the stream the turn returned: either one stops the attempt in flight the way a stop always does, and no further account is started or switched to. (Cancelling the stream stops a turn in every mode, not only this one.)

The switch path is the one measured live for the form; the automatic walk itself is verified with a scripted `claude` only.

### An account that cannot serve at all

When Claude Code reports that an account's login expired (`authentication_failed`), or that it is on hold, unverified or has a billing problem, the plugin writes a note naming the account and what to do:

```text
▌ **claude account:** the Claude account "work" is not logged in (its login expired or
was revoked). Log in again with `CLAUDE_CONFIG_DIR=~/.claude-work claude auth login`,
then resend your message. Or pick a model from the "personal" account and resend.
```

The account and the login command are the ones the turn ran on: after an earlier failover moved the conversation, that is the account it moved to, not the provider's own. The last sentence appears only when another account is configured. With `"accountFailover": "ask"` it is replaced by the switch form, and with `"auto"` the turn moves to the next account on its own and its note names the reason instead; either way the switch then lasts until opencode restarts, so restart after logging in again to move back.
