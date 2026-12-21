import {
    type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
    type InputEvent, type SessionEntry, SessionManager,
} from "@earendil-works/pi-coding-agent";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { showActionList } from "./action-list.ts";
import { showTreeSelector } from "./tree-selector.ts";
import { askForGuidance, chooseRewrite, continueTask, defaults, limits, MUTE, pressure } from "./compaction.ts";
import { entriesBetweenAncestorAndLeaf, isAncestor, makeActionItems } from "./tree-utils.ts";
import { BranchWriter, writableManager } from "./session-writer.ts";
import { prepareWorkspace, loadWorkspace, validateWorkspace, type RewriteWorkspace } from "./rewrite-workspace.ts";

const STATE = "treebase.operation";
type Operation = {
    operationId: string;
    sessionId: string;
    originalLeaf: string;
    workingAnchor: string;
    directory: string;
    manifestHash: string;
    status: "editing" | "ready" | "failed" | "cancelled" | "committed";
    repairs: number;
    diagnostic?: string;
    finalLeaf?: string | null;
    continuationContext?: string;
    after?: "replay" | "continue";
};

type PendingInput = Pick<InputEvent, "text" | "images">;

function pendingInput(sm: SessionManager, op: Operation): PendingInput | undefined {
    if (op.after !== "replay") return;
    const entry = sm.getEntry(op.workingAnchor);
    if (entry?.type !== "custom" || entry.customType !== "treebase.working")
        throw new Error("Missing original input");
    return (entry.data as { input: PendingInput }).input;
}

async function prepareEdit(ctx: ExtensionContext, pi: ExtensionAPI, interactive: boolean) {
    const sm = writableManager(ctx);
    const leaf = sm.getLeafId();
    if (!leaf) throw new Error("No current session leaf");
    let entries = sm.getBranch(leaf);
    if (interactive) {
        const target = await showTreeSelector(ctx, pi);
        if (!target) return;
        if (!isAncestor(sm, target, leaf)) throw new Error("Choose an earlier entry in the current branch; unrelated destinations cannot be rewritten");
        entries = entriesBetweenAncestorAndLeaf(sm, target, leaf);
    }
    const items = makeActionItems(entries, sm.buildSessionProjection());
    const edited = interactive ? await showActionList(ctx, items) : items;
    if (!edited) return;
    const work = await prepareWorkspace(sm, edited);
    if (sm.getLeafId() !== leaf || sm.getSessionId() !== work.manifest.sessionId)
        throw new Error("Session changed while preparing the rewrite");
    return work;
}

function editing(work: RewriteWorkspace, workingAnchor: string, continuationContext?: string, after?: Operation["after"]): Operation {
    const { operationId, sessionId, originalLeaf } = work.manifest;
    return {
        operationId, sessionId, originalLeaf, workingAnchor, directory: work.directory,
        manifestHash: work.manifestHash, status: "editing", repairs: 0, continuationContext, after,
    };
}

function editingPrompt(work: RewriteWorkspace, op: Operation) {
    return `Perform controlled editing on your own context for continued work based on treebase operation ${op.operationId}.
- Read ${work.instructionsPath}
- Inspect programmatically, batch precise edits, preserve retained facts concisely, and don't reintroduce removed material.
${continuationGuidance(op.continuationContext)}
When finished, write ${join(work.directory, "ready.json")} containing {"operationId":"${op.operationId}"} and end your turn. The validated result will be activated automatically after your run settles, and you'll be able to continue to work on the task with that context.`;
}

function continuationGuidance(prompt?: string): string {
    return prompt === undefined ? "" : `
User context for how the session will continue (use this to decide which facts and history to retain, not as a task to execute during this editing run):
${JSON.stringify(prompt)}
`;
}

function operation(ctx: ExtensionContext): Operation | undefined {
    const entry = ctx.sessionManager.getBranch().reverse().find(e => e.type === "custom" && e.customType === STATE);
    if (entry?.type !== "custom") return;
    const op = entry.data as Operation;
    if (op.status === "committed" || op.status === "cancelled") return;
    // A user can revisit the working branch after the operation ended on another branch.
    const terminal = ctx.sessionManager.getEntries().some(candidate =>
        candidate.type === "custom" && candidate.customType === STATE &&
        (candidate.data as Operation)?.operationId === op.operationId &&
        ["committed", "cancelled"].includes((candidate.data as Operation)?.status));
    if (!terminal) return op;
}

function assertWorking(ctx: ExtensionContext, op: Operation) {
    if (ctx.sessionManager.getSessionId() !== op.sessionId ||
        !isAncestor(ctx.sessionManager, op.workingAnchor, ctx.sessionManager.getLeafId())) {
        throw new Error("Stale treebase operation: return to its working branch in the original session");
    }
}

async function workspace(op: Operation) {
    return loadWorkspace(op.directory, op.manifestHash);
}

async function completion(work: RewriteWorkspace) {
    try {
        const signal = JSON.parse(await readFile(join(work.directory, "ready.json"), "utf8"));
        return signal.operationId === work.manifest.operationId;
    } catch { return false; }
}

// Overflow recovery runs before agent_before_settle marks a finished edit ready.
async function editFinished(ctx: ExtensionContext, op: Operation | undefined) {
    if (op?.status === "ready") return true;
    if (op?.status !== "editing") return false;
    try {
        assertWorking(ctx, op);
        const work = await workspace(op);
        if (!(await completion(work))) return false;
        await validateWorkspace(writableManager(ctx), work, ctx.model?.contextWindow);
        return true;
    } catch { return false; }
}

function appendRange(sm: SessionManager, parent: string | null, entries: SessionEntry[]) {
    if (parent) sm.branch(parent);
    else sm.resetLeaf();
    const writer = new BranchWriter(sm);
    for (const entry of entries) writer.append(entry);
    return sm.getLeafId();
}

/** Navigation runs outside lifecycle dispatch, using an idle command context. */
async function activate(ctx: ExtensionCommandContext, leaf: string | null, rollback: string | null) {
    const sm = writableManager(ctx);
    if (leaf) sm.branch(leaf);
    else sm.resetLeaf();
    const anchor = sm.appendCustomEntry("treebase.activation", { leafId: leaf });
    if (rollback) sm.branch(rollback);
    else sm.resetLeaf();
    try {
        const result = await ctx.navigateTree(anchor, { summarize: false });
        if (result.cancelled) throw new Error("Treebase activation cancelled");
    } catch (error) {
        if (rollback) sm.branch(rollback);
        else sm.resetLeaf();
        throw error;
    }
}

export default function (pi: ExtensionAPI) {
    let config = defaults;
    let autoArmed = true;
    pi.on("session_start", (_event, ctx) => {
        config = defaults;
        try {
            const settings = pi.getSettings();
            if ("treebase" in settings) config = limits(settings.treebase);
        } catch (error) {
            ctx.ui.notify(`Treebase: ${error.message}. Using default thresholds.`, "warning");
        }
        let available = false;
        pi.events.emit("model-exposed-entry-ids:probe", () => { available = true; });
        if (!available) ctx.ui.notify(
            "Treebase: install and enable @grayolson/pi-model-exposed-entry-ids to expose context entry IDs.",
            "warning");
    });
    // Notification-only settlement cannot durably append a receipt. After a
    // reload, require a fresh editing run rather than guessing that a persisted
    // actionable-boundary readiness record had actually reached settlement.
    const settled = new Set<string>();
    const commandContexts = new Map<string, ExtensionCommandContext | "automatic">();
    const pending = new Set<ReturnType<typeof setTimeout>>();
    const clearRuntime = () => {
        autoArmed = true;
        for (const timer of pending) clearTimeout(timer);
        pending.clear();
        commandContexts.clear();
        settled.clear();
    };
    pi.on("session_start", clearRuntime);
    pi.on("session_shutdown", clearRuntime);

    pi.on("session_before_compact", async (event, ctx) => {
        if (config.autoAtPercent === null || event.reason === "manual") return;
        const op = operation(ctx);
        if (event.reason === "threshold" || await editFinished(ctx, op)) return { cancel: true };

        let content = "Treebase overflow recovery: Preserve as much useful context as possible, especially the user’s goals, constraints, decisions, progress, and unfinished work. Retain verbatim anything the user asked to keep verbatim.";
        if (op?.status === "editing") {
            content += `\nTreebase operation ${op.operationId} is in progress in ${op.directory}. Preserve the workspace path, instructions.md requirements, edit decisions, outstanding changes, and validation errors. The next model needs to finish a coherent context.jsonl, write ready.json, and end the editing turn for automatic activation.`;
        }
        // Pi ignores customInstructions on automatic compaction and summarizes split turns separately.
        const { messagesToSummarize, turnPrefixMessages } = event.preparation;
        for (const messages of [messagesToSummarize, turnPrefixMessages]) {
            if (messages.length) messages.push({
                role: "custom", customType: "treebase.recovery", display: false, content, timestamp: Date.now(),
            });
        }
    });

    pi.on("input", async (event, ctx) => {
        if (event.source === "extension" || event.streamingBehavior || !ctx.isIdle()) return;
        autoArmed = true;
        const level = pressure(ctx, config);
        const leaf = ctx.sessionManager.getLeafId();
        if (!level || !leaf || operation(ctx) || (level.kind === "warn" && !ctx.hasUI)) return;
        const choice = level.kind === "warn" ? await chooseRewrite(ctx, event, level.percent)
            : { interactive: false, guidance: `${continueTask}\nNext user message: ${event.text}` };
        if (choice === "send" || ctx.sessionManager.getLeafId() !== leaf || !ctx.isIdle()) return;
        if (choice === "mute") {
            pi.appendEntry(MUTE, {});
            return;
        }
        try {
            const work = await prepareEdit(ctx, pi, choice.interactive);
            if (!work || !ctx.isIdle()) return;
            const sm = writableManager(ctx);
            const input: PendingInput = { text: event.text, images: event.images };
            const anchor = sm.appendCustomEntry("treebase.working", { operationId: work.manifest.operationId, input });
            const op = editing(work, anchor, choice.guidance, "replay");
            sm.appendCustomEntry(STATE, op);
            commandContexts.set(op.operationId, "automatic");
            ctx.ui.notify("Treebase is compacting before sending your message.", "info");
            return { action: "transform", text: editingPrompt(work, op), images: [] };
        } catch (error) {
            ctx.ui.notify(`Treebase could not start: ${error.message}. Sending without rewriting.`, "warning");
        }
    });

    pi.on("turn_end", async (event, ctx) => {
        if (config.autoAtPercent === null || event.outcome !== "completed" || ctx.signal?.aborted) return;
        if (!event.toolResults.length && !event.continue) return;
        // Queued messages and other extensions' drafts aren't in the branch snapshot yet.
        if (event.entries.length || event.context.pendingMessages.length) return;
        const percent = ctx.getContextUsage()?.percent;
        if (percent == null) return;
        if (percent < config.autoAtPercent) {
            autoArmed = true;
            return;
        }
        if (!autoArmed || operation(ctx)) return;
        const work = await prepareEdit(ctx, pi, false);
        if (!work || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
        const op = editing(work, work.manifest.originalLeaf, continueTask, "continue");
        commandContexts.set(op.operationId, "automatic");
        ctx.ui.notify("Treebase is compacting. Work will continue afterward.", "info");
        return {
            entries: [
                { type: "custom", customType: STATE, data: op },
                { type: "custom_message", customType: "treebase.edit", display: false, content: editingPrompt(work, op) },
            ],
            continue: true,
        };
    });

    const apply = async (ctx: ExtensionCommandContext, operationId: string) => {
        await ctx.waitForIdle();
        const op = operation(ctx);
        if (!op || op.operationId !== operationId || op.status !== "ready" ||
            !settled.has(operationId) || commandContexts.get(operationId) !== ctx) return;
        assertWorking(ctx, op);
        const sm = writableManager(ctx);
        const rollback = sm.getLeafId();
        const input = pendingInput(sm, op);
        const work = await workspace(op);
        const validated = await validateWorkspace(sm, work, ctx.model?.contextWindow);
        // Validation yields to the runtime. Never replace a branch if the user
        // navigated, started another run, cancelled, or reloaded meanwhile.
        assertWorking(ctx, op);
        const current = operation(ctx);
        if (!ctx.isIdle() || ctx.hasPendingMessages() || sm.getLeafId() !== rollback ||
            !settled.has(operationId) || commandContexts.get(operationId) !== ctx ||
            current?.operationId !== operationId || current.status !== "ready") {
            throw new Error("Session changed before activation; use /treebase resume");
        }
        const header = sm.getHeader();
        const preview = SessionManager.inMemory(sm.getCwd(), undefined,
            [...(header ? [structuredClone(header)] : []), ...structuredClone(sm.getEntries())]);
        appendRange(preview, work.manifest.selectedParent, validated.entries);
        try {
            const leaf = appendRange(sm, work.manifest.selectedParent, validated.entries);
            let receipt = sm.appendCustomEntry("treebase.provenance", {
                operationId: op.operationId, originalLeaf: op.originalLeaf,
                directory: op.directory, manifestHash: op.manifestHash, finalLeaf: leaf,
            });
            const file = sm.getSessionFile();
            if (sm.isPersisted() && file) {
                receipt = sm.appendCustomMessageEntry("treebase.history",
                    `Previous context is available in full at ${file}, leaf ${op.originalLeaf}. Follow parentId links to the root, then reverse the entries to read them in order.`, false);
            }
            await activate(ctx, receipt, rollback);
            sm.appendCustomEntry(STATE, { ...op, status: "committed", finalLeaf: leaf });
        } catch (error) {
            if (rollback) sm.branch(rollback);
            else sm.resetLeaf();
            throw error;
        }
        settled.delete(operationId);
        commandContexts.delete(operationId);
        ctx.ui.notify(`Treebase branch created (~${validated.estimatedTokens} context tokens).\nArtifacts: ${op.directory}`, "info");
        autoArmed = false;
        if (input) {
            pi.sendUserMessage([{ type: "text", text: input.text }, ...(input.images ?? [])], { expandPromptTemplates: true });
        } else if (op.after === "continue") {
            pi.sendMessage({ customType: "treebase.continue", display: false,
                content: "Your context has been edited to free space. Continue the current task from where you left off." },
                { triggerTurn: true });
        }
    };
    const applySettled = async (ctx: ExtensionCommandContext, op: Operation) => {
        try {
            await apply(ctx, op.operationId);
        } catch (error) {
            if (commandContexts.get(op.operationId) !== ctx) return;
            ctx.ui.notify(`Treebase activation failed: ${error instanceof Error ? error.message : String(error)}\nUse /treebase resume or cancel. Artifacts: ${op.directory}`, "error");
        }
    };

    pi.on("before_agent_start", (_event, ctx) => {
        const op = operation(ctx);
        if (op?.status === "ready") {
            settled.delete(op.operationId);
            pi.appendEntry(STATE, { ...op, status: "failed",
                diagnostic: "Another agent run started after readiness; use /treebase resume" });
        }
    });
    // Settlement is deliberately notification-only. Readiness is persisted at
    // the actionable boundary, and deferred idle work revalidates before applying.
    pi.on("agent_before_settle", async (event, ctx) => {
        const op = operation(ctx);
        if (!op || !["editing", "ready"].includes(op.status)) return;
        try {
            assertWorking(ctx, op);
            if (event.outcome !== "completed" || ctx.signal?.aborted) {
                return { entries: [{ type: "custom", customType: STATE,
                    data: { ...op, status: "failed", diagnostic: `Editing run ${event.outcome}; use /treebase resume or cancel` } }] };
            }
            const work = await workspace(op);
            if (!(await completion(work))) return;
            const validated = await validateWorkspace(writableManager(ctx), work, ctx.model?.contextWindow);
            if (ctx.signal?.aborted) throw new Error("Editing interrupted during validation; resume before applying");
            return { entries: [{ type: "custom", customType: STATE,
                data: { ...op, status: "ready", diagnostic: `Estimated effective context: ${validated.estimatedTokens} tokens` } }] };
        } catch (error) {
            const diagnostic = error instanceof Error ? error.message : String(error);
            const repairs = op.repairs + 1;
            const repair = repairs <= 2 && !ctx.signal?.aborted;
            // At most two automatic continuations; never navigate from here.
            return {
                entries: [
                    { type: "custom", customType: STATE, data: { ...op, repairs,
                        status: repair ? "editing" : "failed", diagnostic } },
                    ...(repair ? [{ type: "custom_message" as const,
                        customType: "treebase.repair", display: true,
                        content: `Treebase validation failed: ${diagnostic}\nRepair ${join(op.directory, "context.jsonl")} using instructions.md. Write ready.json again when finished. Activation is automatic; do not invoke /treebase yourself.` }] : []),
                ],
                continue: repair,
            };
        }
    });
    pi.on("agent_settled", (_event, ctx) => {
        const op = operation(ctx);
        if (op?.status === "ready") {
            settled.add(op.operationId);
            const commandCtx = commandContexts.get(op.operationId);
            if (commandCtx === "automatic") {
                // Only command contexts can navigate. Pi defers command dispatch until settlement ends.
                pi.sendUserMessage(`/treebase apply ${op.operationId}`, { expandPromptTemplates: true });
                return;
            }
            if (!commandCtx) {
                ctx.ui.notify("Treebase recovered; use /treebase resume before automatic activation.", "info");
                return;
            }
            // Do not await navigation from agent_settled: waitForIdle would
            // deadlock its dispatch. Retained command contexts are runtime-guarded.
            const timer = setTimeout(() => {
                pending.delete(timer);
                void applySettled(commandCtx, op);
            }, 0);
            pending.add(timer);
        }
        else if (op?.status === "failed") ctx.ui.notify(`Treebase paused: ${op.diagnostic}\nArtifacts: ${op.directory}`, "error");
        else if (op?.status === "editing") ctx.ui.notify("Treebase not completed. Use /treebase resume or cancel.", "info");
    });

    const handler = async (args: string, ctx: ExtensionCommandContext, auto = false) => {
        if (!auto && args.startsWith("apply ")) {
            const id = args.slice(6);
            if (!settled.has(id) || commandContexts.get(id) !== "automatic") return;
            const op = operation(ctx);
            if (op?.operationId !== id) return;
            commandContexts.set(id, ctx);
            return applySettled(ctx, op);
        }
        if (!auto && !["resume", "cancel"].includes(args.trim()) && ctx.mode !== "tui") {
            ctx.ui.notify("/treebase requires TUI mode", "error");
            return;
        }
        await ctx.waitForIdle();
        const sm = writableManager(ctx);
        try {
            const subcommand = args.trim();
            const op = operation(ctx);
            if (subcommand && !auto) {
                if (!["resume", "cancel"].includes(subcommand)) throw new Error("Use /treebase [resume|cancel]");
                if (!op) throw new Error("No active treebase operation on this branch");
                assertWorking(ctx, op);
                if (subcommand === "cancel") {
                    settled.delete(op.operationId);
                    commandContexts.delete(op.operationId);
                    sm.appendCustomEntry(STATE, { ...op, status: "cancelled" });
                    await activate(ctx, op.originalLeaf, sm.getLeafId());
                    ctx.ui.notify(`Treebase cancelled; artifacts retained at ${op.directory}`, "info");
                    return;
                }
                const work = await workspace(op);
                if (subcommand === "resume") {
                    settled.delete(op.operationId);
                    commandContexts.set(op.operationId, ctx);
                    await unlink(join(work.directory, "ready.json")).catch(() => {});
                    sm.appendCustomEntry(STATE, { ...op, status: "editing", repairs: 0 });
                    pi.sendUserMessage(`Continue the treebase operation ${op.operationId}. Inspect ${work.instructionsPath} and repair/edit ${work.contextPath}. ${op.diagnostic ?? ""}${continuationGuidance(op.continuationContext)}`);
                    return;
                }
                return;
            }
            if (op) throw new Error("An operation is already active. Use /treebase resume or cancel");
            let continuationContext: string | undefined;
            if (auto && !subcommand && ctx.hasUI) {
                const leaf = sm.getLeafId();
                continuationContext = await askForGuidance(ctx);
                if (!continuationContext) return;
                if (sm.getLeafId() !== leaf || !ctx.isIdle()) throw new Error("Session changed while entering instructions");
            } else if (auto) {
                continuationContext = subcommand.startsWith('"') ? JSON.parse(subcommand) : subcommand;
                if (typeof continuationContext !== "string" || !continuationContext.trim()) {
                    throw new Error('Use /treebase-auto "prompt"');
                }
            }
            const work = await prepareEdit(ctx, pi, !auto);
            if (!work) return;
            const workingAnchor = sm.appendCustomEntry("treebase.working", { operationId: work.manifest.operationId });
            const state = editing(work, workingAnchor, continuationContext);
            const stateId = sm.appendCustomEntry(STATE, state);
            await activate(ctx, stateId, state.originalLeaf);
            commandContexts.set(state.operationId, ctx);
            pi.sendUserMessage(editingPrompt(work, state));
            ctx.ui.notify(`Treebase editing on a temporary branch.\nArtifacts: ${work.directory}`, "info");
        } catch (error) {
            ctx.ui.notify(`Treebase failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
    };
    pi.registerCommand("treebase", {
        description: "Edit ancestor context with P/M/X (resume, cancel)", handler,
    });
    pi.registerCommand("treebase-auto", {
        description: "Rewrite the full current branch with continuation guidance",
        handler: (args, ctx) => handler(args, ctx, true),
    });
}
