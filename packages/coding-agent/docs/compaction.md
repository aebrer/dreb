# Compaction & Branch Summarization

LLMs have limited context windows. When conversations grow too long, dreb uses compaction to summarize older content while preserving recent work. This page covers both auto-compaction and branch summarization.

**Source files** ([dreb](https://github.com/aebrer/dreb)):
- [`packages/coding-agent/src/core/compaction/compaction.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/compaction.ts) - Auto-compaction logic
- [`packages/coding-agent/src/core/compaction/branch-summarization.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/branch-summarization.ts) - Branch summarization
- [`packages/coding-agent/src/core/compaction/utils.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/utils.ts) - Shared utilities (file tracking, serialization)
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/session-manager.ts) - Entry types (`CompactionEntry`, `BranchSummaryEntry`)
- [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/extensions/types.ts) - Extension event types

For TypeScript definitions in your project, inspect `node_modules/@dreb/coding-agent/dist/`.

## Overview

dreb has two summarization mechanisms:

| Mechanism | Trigger | Purpose |
|-----------|---------|---------|
| Compaction | Context exceeds threshold, or `/compact` | Summarize old messages to free up context |
| Branch summarization | `/tree` navigation | Preserve context when switching branches |

Both use the same structured summary format and track file operations cumulatively.

## Compaction

### When It Triggers

Auto-compaction triggers when:

```
contextTokens > contextWindow - reserveTokens
```

By default, `reserveTokens` is 16384 tokens (configurable in `~/.dreb/agent/settings.json` or `<project-dir>/.dreb/settings.json`). This leaves room for the LLM's response.

The threshold is checked after a run ends, before a new prompt, and inside a running agent loop before each LLM request. Mid-turn checks run only when context is settled on a user or tool-result message, after all tool calls from the preceding assistant message have matching results. If the threshold is crossed, dreb compacts and replaces the running loop's context before that loop makes its next request; it does not start a second agent run. The check after a run that ended in a safety refusal is skipped: compacting after an interrupted assistant error resumes that request (see below), which would re-send the refused turn. The check before your next prompt still compacts if needed.

When a provider rejects a request as too large, auto-compaction compacts and retries that request once, whatever the threshold says. This covers context-window errors and byte caps on the request body, such as Anthropic's `request_too_large`, Amazon Bedrock's `Input is too long`, a LiteLLM proxy's `ContextWindowExceededError`, or a gateway's HTTP 413 with its standard reason phrase (such as `413 Payload Too Large`). Image-heavy sessions can hit a byte cap with token counts far below the window, which the threshold cannot anticipate. If the retried request is rejected again, recovery stops with an error instead of looping. `dreb -p` and SDK callers awaiting `session.prompt()` wait for the retried request and get its response; if recovery gives up, `dreb -p` prints the reason to stderr and exits 1. Recent messages kept verbatim (`keepRecentTokens`) keep their images. Rate limits are not size rejections, even when worded like one: a throttle such as Bedrock's `Too many tokens, please wait before trying again.` is retried with backoff (see [Retry settings](settings.md#retry)) and never triggers overflow compaction. If the backoff retry is then rejected as too large, that request is compacted and retried like any other size rejection.

When a response reaches its configured output limit, length retries discard the partial response and retry at that same configured limit; they never increase `maxTokens`. After those retries are exhausted, dreb distinguishes a genuine output-budget failure from possible context pressure. It enters one reactive compact-and-retry recovery only when the provider reports context exhaustion, recorded usage reaches `contextWindow`, or the measured request input plus configured output maximum could not fit in the window. Otherwise the turn fails loudly without discarding conversation history. This reactive recovery does not change the proactive threshold above: a large theoretical output maximum alone never triggers early compaction.

You can also trigger manually with `/compact [instructions]`, where optional instructions focus the summary.

### Continuing After Auto-Compaction

Successful overflow recovery and automatic compaction of an interrupted assistant error resume that request. Mid-turn threshold compaction continues naturally inside the already running tool loop. A successful post-run threshold compaction otherwise continues when steering or follow-up work is queued.

Enable **Continue after auto-compaction** in terminal `/settings` or dashboard Settings to keep other pending tool-loop work moving after successful automatic compaction:

```json
{
  "compaction": {
    "continueAfterAutoCompaction": true
  }
}
```

The setting never invents work: when the last message is a normally completed assistant answer and no input is queued, dreb leaves the run finished instead of calling `continue()`. It can still keep pending work running and incurring model cost indefinitely, so it is off by default. Failed or cancelled automatic compactions do not continue, and manual `/compact` never continues because of this setting.

### How It Works

1. **Find cut point**: Walk backwards from newest message, accumulating token estimates until `keepRecentTokens` (default 20k, configurable in `~/.dreb/agent/settings.json` or `<project-dir>/.dreb/settings.json`) is reached
2. **Extract messages**: Collect messages from the previous kept boundary (or start) up to cut point — the previous kept tail is re-summarized, not dropped
3. **Generate summary**: Call LLM to summarize with structured format (prefix replay when available — see [How the Summary Request Is Built](#how-the-summary-request-is-built))
4. **Append entry**: Save `CompactionEntry` with summary and `firstKeptEntryId`
5. **Reload**: Session reloads, using summary + messages from `firstKeptEntryId` onwards

```
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┘
                └────────┬───────┘ └──────────────┬──────────────┘
               messagesToSummarize            kept messages
                                   ↑
                          firstKeptEntryId (entry 4)

After compaction (new entry appended):

  entry:  0     1     2     3      4     5     6      7      8     9     10
        ┌─────┬─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┴─────┘
               └──────────┬──────┘ └──────────────────────┬───────────────────┘
                 not sent to LLM                    sent to LLM
                                                         ↑
                                              starts from firstKeptEntryId

What the LLM sees:

  ┌────────┬─────────┬─────┬─────┬──────┬──────┬─────┬──────┐
  │ system │ summary │ usr │ ass │ tool │ tool │ ass │ tool │
  └────────┴─────────┴─────┴─────┴──────┴──────┴─────┴──────┘
       ↑         ↑      └─────────────────┬────────────────┘
    prompt   from cmp          messages from firstKeptEntryId
```

### Split Turns

A "turn" starts with a user message and includes all assistant responses and tool calls until the next user message. Normally, compaction cuts at turn boundaries.

When a single turn exceeds `keepRecentTokens`, the cut point lands mid-turn at an assistant message. This is a "split turn":

```
Split turn (one huge turn exceeds budget):

  entry:  0     1     2      3     4      5      6     7      8
        ┌─────┬─────┬─────┬──────┬─────┬──────┬──────┬─────┬──────┐
        │ hdr │ usr │ ass │ tool │ ass │ tool │ tool │ ass │ tool │
        └─────┴─────┴─────┴──────┴─────┴──────┴──────┴─────┴──────┘
                ↑                                     ↑
         turnStartIndex = 1                  firstKeptEntryId = 7
                │                                     │
                └──── turnPrefixMessages (1-6) ───────┘
                                                      └── kept (7-8)

  isSplitTurn = true
  messagesToSummarize = []  (no complete turns before)
  turnPrefixMessages = [usr, ass, tool, ass, tool, tool]
```

A split turn is not a special case for summarization. The discarded range — complete turns before the split turn plus the early part of the split turn — is one contiguous run of messages, summarized in a single summary (replay-based when available, see [How the Summary Request Is Built](#how-the-summary-request-is-built)). The kept tail, starting at `firstKeptEntryId`, is appended verbatim.

### Cut Point Rules

Valid cut points are:
- User messages
- Assistant messages
- BashExecution messages
- Custom messages (custom_message, branch_summary)

Never cut at tool results (they must stay with their tool call).

### CompactionEntry Structure

Defined in [`session-manager.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface CompactionEntry<T = unknown> {
  type: "compaction";
  id: string;
  parentId: string;
  timestamp: string;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default compaction uses this for details (from compaction.ts):
interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Extensions can store any JSON-serializable data in `details`. The default compaction tracks file operations, but custom extension implementations can use their own structure.

See [`prepareCompaction()`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/compaction.ts) and [`compact()`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/compaction.ts) for the implementation.

## Branch Summarization

### When It Triggers

When you use `/tree` to navigate to a different branch, dreb offers to summarize the work you're leaving. This injects context from the left branch into the new branch.

### How It Works

1. **Find common ancestor**: Deepest node shared by old and new positions
2. **Collect entries**: Walk from old leaf back to common ancestor
3. **Prepare with budget**: Include messages up to token budget (newest first)
4. **Generate summary**: Call LLM with structured format
5. **Append entry**: Save `BranchSummaryEntry` at navigation point

```
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D ─ [summary of B,C,D]
    A ───┤
         └─ E ─ F (new leaf)
```

### Cumulative File Tracking

Both compaction and branch summarization track files cumulatively. When generating a summary, dreb extracts file operations from:
- Tool calls in the messages being summarized
- Previous compaction or branch summary `details` (if any)

This means file tracking accumulates across multiple compactions or nested branch summaries, preserving the full history of read and modified files.

### BranchSummaryEntry Structure

Defined in [`session-manager.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface BranchSummaryEntry<T = unknown> {
  type: "branch_summary";
  id: string;
  parentId: string;
  timestamp: string;
  summary: string;
  fromId: string;      // Entry we navigated from
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default branch summarization uses this for details (from branch-summarization.ts):
interface BranchSummaryDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Same as compaction, extensions can store custom data in `details`.

See [`collectEntriesForBranchSummary()`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/branch-summarization.ts), [`prepareBranchEntries()`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/branch-summarization.ts), and [`generateBranchSummary()`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/branch-summarization.ts) for the implementation.

## Summary Format

Both compaction and branch summarization use the same structured format:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [Data needed to continue]

<read-files>
path/to/file1.ts
path/to/file2.ts
</read-files>

<modified-files>
path/to/changed.ts
</modified-files>
```

### How the Summary Request Is Built

By default, summarization **replays the live request prefix** instead of serializing the conversation into one cold prompt. The summary request is built like a real turn: the session's system prompt, tools, and thinking level, followed by the conversation as live conversation messages — starting with the previous compaction-summary message when one exists (it was the first message of the last real request), then the messages being summarized — with the summarize instruction appended as a final user message. The replayed prefix is byte-identical to the last real request, so a server that reuses a cached prefix for requests sharing that prefix can serve the summary with only the instruction and summary tokens new. How much it hits depends on the server's cache-reuse semantics and the session's checkpoint history: on a basalt v0.9.0 local route, a realistic multi-turn session measured a 96% replay hit (the server resumes at the deepest conversation checkpoint inside the shared prefix and re-prefills only the remainder), while a session that compacts with little checkpoint history behind it — e.g. one huge first request — reuses far less, because no recent checkpoint sits near where the replay diverges. The recorded hit rate below makes this measurable per stack; it matters most on local stacks, where a cold prefill of the full history can take minutes and a hit is the difference between seconds and minutes.

The replayed prefix is byte-identical to the last real request: messages go through the same conversion as the live request path (including image filtering), the previous summary rides in the replayed anchor message instead of being re-embedded in the instruction, and trailing messages are only ever cut from the end to fit the window. The instruction is a clearly labeled user message asking for the structured summary and forbidding tool calls or continuing the task.

The summary request's `usage` is recorded on the compaction result and persisted in the session log (`CompactionEntry.details`: `summaryUsage`, `summaryPath`, `fallbackReason`), so cache hits, misses, and fallbacks are inspectable after the fact. Cache hit rate is `cacheRead / (cacheRead + input)`; when the summary response arrives, the compaction display (TUI loader, dashboard status line) switches to **fast compacting context** above a 90% hit rate and **slow compacting context** at or below it. The hit rate also stays on the post-compact summary block/card in the TUI and dashboard, derived from the recorded summary usage, so it remains readable after the in-flight indicator clears.

Replay is skipped and the serialization fallback is used when:

- An extension has active `context` or `before_provider_request` handlers that would transform the request.
- The replay response is not a clean summary: a non-`stop` reason (provider error or length truncation), tool-call content, or empty text all fall back.
- The replay request fails, or the replayed prefix (including the anchor) does not fit the context window even after rollback (below).

Every fallback records its reason in `fallbackReason` instead of failing silently.

If the replayed messages plus instruction plus summary budget would not fit the model's context window, trailing messages are rolled back out of the summary request into the kept tail verbatim — `firstKeptEntryId` moves earlier, so nothing is lost. The anchor message is never rolled back. The new boundary always lands on a valid cut point, never at a tool result whose tool call would be summarized away. If the walk runs off the front of the messages being summarized, the replay is discarded and the fallback runs with the original boundary.

**Fallback: message serialization.** When replay is unavailable or rejected, messages are serialized to text via [`serializeConversation()`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/compaction/utils.ts):

```
[User]: What they said
[Assistant thinking]: Internal reasoning
[Assistant]: Response text
[Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
[Tool result]: Output from tool
```

This prevents the model from treating it as a conversation to continue. Tool results are serialized in full — there is no truncation, so summaries see complete `read` and `bash` output. The fallback prompt is not size-checked, so an oversized fallback conversation can exceed the context window; that failure surfaces like any other compaction failure.

## Custom Summarization via Extensions

Extensions can intercept and customize both compaction and branch summarization. See [`extensions/types.ts`](https://github.com/aebrer/dreb/blob/master/packages/coding-agent/src/core/extensions/types.ts) for event type definitions.

### session_before_compact

Fired before auto-compaction or `/compact`. Can cancel or provide custom summary. See `SessionBeforeCompactEvent` and `CompactionPreparation` in the types file.

```typescript
dreb.on("session_before_compact", async (event, ctx) => {
  const { preparation, branchEntries, customInstructions, signal } = event;

  // preparation.messagesToSummarize - messages to summarize
  // preparation.turnPrefixMessages - split turn prefix (if isSplitTurn)
  // preparation.previousSummary - previous compaction summary
  // preparation.fileOps - extracted file operations
  // preparation.tokensBefore - context tokens before compaction
  // preparation.firstKeptEntryId - where kept messages start
  // preparation.settings - compaction settings

  // branchEntries - all entries on current branch (for custom state)
  // signal - AbortSignal (pass to LLM calls)

  // Cancel:
  return { cancel: true };

  // Custom summary:
  return {
    compaction: {
      summary: "Your summary...",
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      details: { /* custom data */ },
    }
  };
});
```

#### Converting Messages to Text

To generate a summary with your own model, convert messages to text using `serializeConversation`:

```typescript
import { convertToLlm, serializeConversation } from "@dreb/coding-agent";

dreb.on("session_before_compact", async (event, ctx) => {
  const { preparation } = event;
  
  // Convert AgentMessage[] to Message[], then serialize to text
  const conversationText = serializeConversation(
    convertToLlm(preparation.messagesToSummarize)
  );
  // Returns:
  // [User]: message text
  // [Assistant thinking]: thinking content
  // [Assistant]: response text
  // [Assistant tool calls]: read(path="..."); bash(command="...")
  // [Tool result]: output text

  // Now send to your model for summarization
  const summary = await myModel.summarize(conversationText);
  
  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
    }
  };
});
```

See [custom-compaction.ts](../examples/extensions/custom-compaction.ts) for a complete example using a different model.

### session_before_tree

Fired before `/tree` navigation. Always fires regardless of whether user chose to summarize. Can cancel navigation or provide custom summary.

```typescript
dreb.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - where we're navigating to
  // preparation.oldLeafId - current position (being abandoned)
  // preparation.commonAncestorId - shared ancestor
  // preparation.entriesToSummarize - entries that would be summarized
  // preparation.userWantsSummary - whether user chose to summarize

  // Cancel navigation entirely:
  return { cancel: true };

  // Provide custom summary (only used if userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        details: { /* custom data */ },
      }
    };
  }
});
```

See `SessionBeforeTreeEvent` and `TreePreparation` in the types file.

## Settings

Configure compaction in `~/.dreb/agent/settings.json` or `<project-dir>/.dreb/settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "continueAfterAutoCompaction": false,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable auto-compaction |
| `continueAfterAutoCompaction` | `false` | Continue pending work after successful automatic compaction; completed answers and manual `/compact` stay finished |
| `reserveTokens` | `16384` | Tokens to reserve for LLM response |
| `keepRecentTokens` | `20000` | Recent tokens to keep (not summarized) |

Disable auto-compaction with `"enabled": false`. You can still compact manually with `/compact`.
