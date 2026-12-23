---
title: 'Moving a conversation to and from a terminal'
description: 'Continue a terminal Claude Code conversation in opencode, or an opencode one in a terminal.'
sidebar:
  order: 10
---

```text
/claude-code-terminal             list this folder's terminal conversations
/claude-code-terminal 335c63b8    continue one in this new session
/claude-code-terminal handoff     continue this conversation in a terminal
```

The plugin answers all three itself: no model is called and nothing is billed. The command is registered on both opencode majors, unless you defined one of that name yourself.

## From a terminal to opencode

Open a new session in the same folder, list the conversations, and send the id of the one you want:

| id | last used | first message |
| --- | --- | --- |
| `335c63b8` | 2h ago | fix the login page |

Your next message goes to **a copy** of that conversation. Claude knows everything that was said in the terminal, and works with this session's model, agent, permissions and tools, under opencode's own instructions. opencode does not show the earlier messages, because a plugin cannot add them to a session. The conversation in the terminal is not touched, even while it is still open there, and it will not see what happens in opencode.

- **Only a new session can take one.** A session that already has a conversation says so and changes nothing.
- **Only this exact folder is searched**, as `claude --resume` does. A conversation started in a parent folder or another worktree is not listed.
- **Listed** are conversations a person started in a terminal or an editor, at most ten. One from `claude -p` is not listed, but its id works. Conversations that belong to an opencode session are left out.
- **The first message costs more than usual once.** Claude Code writes the whole conversation to the prompt cache again, because opencode's tools are not the terminal's. After that it is an ordinary session, and [per-turn stats](./turn-stats.md) and [`maxBudgetUsd`](../configuration/budgets.md) leave out what the terminal had already spent.
- **`/compact` keeps the terminal part.** opencode holds none of it, so in such a session the summary is written from Claude's own copy, as [`forkCompaction`](./compaction-and-thinking.md) does it. On the [interactive transport](./interactive-transport.md) it is not, and there a `/compact` on opencode 2 loses what was said in the terminal.

With several [accounts](../configuration/accounts.md), conversations of every account in the same `accountGroups` group are listed, with the account's name. One that belongs to another account is copied to this session's account first. An account in another group is never listed, read or copied from, and `crossAccountResume: false` limits it to the session's own account.

If the terminal conversation has been deleted before your first message, the reply starts without it and says so.

## From opencode to a terminal

`/claude-code-terminal handoff` prints the command, for example:

```sh
cd ~/code/app && CLAUDE_CONFIG_DIR=~/.claude-work claude --resume 265e41cd-460f-48c8-8a8a-7a215bc45efb --system-prompt-snapshot off
```

`CLAUDE_CONFIG_DIR` is there only for a configured account, and on Windows the command is written for PowerShell. `--system-prompt-snapshot off` gives Claude the terminal's own instructions instead of opencode's, which name tools a terminal does not have.

It is the same conversation, not a copy. Exit it in the terminal before you send the next message in opencode, and Claude knows what you did there. Used in both places at once, each side misses what the other adds. To keep the two apart from the start, add `--fork-session` to the command.
