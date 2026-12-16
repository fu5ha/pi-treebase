# pi-treebase

A guided application of [context-language-models](https://github.com/facebookresearch/context-language-models/tree/main/clm/clm_harness) inspired by interactive git rebase.

## Installation

```bash
pi install npm:@grayolson/pi-treebase
```


## Interactive rewrite

1. Run `/treebase`.
2. In the native tree view, select an entry in the current branch. Everything between the current entry and the selected entry will be part of the context rewrite operation.
3. Classify the selected range:
   - **P — Pick:** keep verbatim, in order.
   - **M — Model choice (default):** let the current agent retain, rewrite,
     consolidate, or remove it.
   - **X — Remove:** exclude it from the resulting branch.

   System/state records, structural reference targets, and inactive raw history
   are shown as **L — Locked** and preserved automatically.
4. A linear history from root to current leaf is generated in a minimal JSONL format.
5. The current agent edits this new branch JSONL using its existing context and
   normal tools on a temporary branch. It receives schemas, sparse choices,
   and editing instructions. No separate agent or restricted sandbox is used.
6. After successful settlement, treebase automatically attempts to apply the
   result from a deferred idle command context. It revalidates the files and
   creates/activates a fresh branch in the same session. Editing prompts and
   tool activity do not enter the final context.

Interrupted or invalid runs are not applied. Use `/treebase resume` to
continue/repair, or `/treebase cancel` to return to the original branch.

## On-demand automatic full-branch rewrite

Run `/treebase-auto` in the Pi terminal or T3 Code to enter your instructions
in an editor. Cancel or leave it blank to keep the current branch unchanged.
To skip the editor, pass your instructions directly: `/treebase-auto "prompt"`.

Treebase rewrites the current branch from its root to the current leaf
without the tree selector or P/M/X picker. All editable
entries default to model choice; locked entries remain preserved.
This command also works outside TUI mode (for example, in T3 Code), as do
`/treebase resume` and `/treebase cancel`. Interactive `/treebase` requires TUI mode.

The prompt gives the editing LLM user context about how the session will
continue, helping it decide what to retain or consolidate. It is guidance for
the rewrite, not a task to execute during editing. The same validation,
automatic activation, and resume/cancel workflow applies, and `/treebase resume`
retains this guidance.

## Fully automatic compaction

At **60%** context usage, Treebase asks before sending your next message. You can:

- Send it without compacting.
- Send it and mute warnings until the next Pi compaction or Treebase rewrite.
- Compact with your own instructions.
- Compact automatically, using your message as guidance.
- Choose entries with the interactive picker (Pi terminal only).

If you compact first, Treebase sends your original message and attachments
after it activates the new branch. Dismissing the prompt sends the message
without compacting. The warning doesn't interrupt a running task.

At **80%**, Treebase rewrites the full branch automatically, even if you
muted warnings.

During a task, it waits for a tool turn to finish, then asks
the model to make room to continue and keep anything you asked to preserve
verbatim. The model decides how much to keep. After activation, it resumes
the task. If the model already finished answering, Treebase waits for your
next message instead.

While automatic rewrites are enabled, Treebase cancels Pi's threshold
compactions. Manual `/compact` still works. Leave Pi's `compaction.enabled`
on for emergency overflow recovery. Treebase asks Pi's summarizer to retain
as much useful context as possible, including any rewrite in progress.

To change the thresholds, add `treebase` to `~/.pi/agent/settings.json` or
the project's `.pi/settings.json`, then reload Pi. Set `warnAtPercent` to
`null` to disable warnings. Set `autoAtPercent` to `null` to hand automatic
compaction back to Pi's settings without changing warnings.

```json
{
  "treebase": {
    "warnAtPercent": 60,
    "autoAtPercent": 80
  }
}
```

Every successful rewrite of a saved session adds a model-only note with the
session file and original leaf ID. The model can follow the parent links to
recover the full previous conversation. In-memory sessions skip this note.
