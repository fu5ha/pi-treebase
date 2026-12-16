import type { ExtensionContext, InputEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimated } from "./rewrite-workspace.ts";
import { writableManager } from "./session-writer.ts";

type Limits = { warnAtPercent: number | null; autoAtPercent: number | null };
export const defaults: Limits = { warnAtPercent: 60, autoAtPercent: 80 };

export function limits(settings: unknown): Limits {
    if (settings === undefined) return defaults;
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
        throw new Error("Expected a treebase settings object");
    const result = { ...defaults };
    for (const key of ["warnAtPercent", "autoAtPercent"] as const) {
        if (!(key in settings)) continue;
        const value = settings[key];
        if (value !== null && !(typeof value === "number" && value > 0 && value <= 100))
            throw new Error(`treebase.${key} must be a percentage above 0 and at most 100, or null`);
        result[key] = value;
    }
    return result;
}

export const continueTask = "You’re nearing the end of your context window. Edit your context to make room to continue the current task. Preserve progress, outstanding work, and constraints. Strive to keep verbatim anything the user asked to retain verbatim.";

export const MUTE = "treebase.mute";

function branchStatus(branch: SessionEntry[]) {
    let muted = false;
    let freshUsage = false;
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type === "compaction") break;
        if (entry.type === "message" && entry.message.role === "assistant" &&
            entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") freshUsage = true;
        if (entry.type !== "custom") continue;
        if (entry.customType === MUTE) muted = true;
        if (entry.customType === "treebase.provenance") return { muted, copiedUsage: !freshUsage };
    }
    return { muted, copiedUsage: false };
}

export function pressure(ctx: ExtensionContext, config: Limits) {
    if (config.autoAtPercent === null && config.warnAtPercent === null) return;
    const usage = ctx.getContextUsage();
    if (!usage?.contextWindow) return;
    const { muted, copiedUsage } = branchStatus(ctx.sessionManager.getBranch());
    // Copied assistant usage describes the old branch until the next response.
    const percent = copiedUsage ? 100 * estimated(writableManager(ctx)) / usage.contextWindow : usage.percent;
    if (percent == null) return;
    if (config.autoAtPercent !== null && percent >= config.autoAtPercent) return { kind: "auto", percent } as const;
    if (!muted && config.warnAtPercent !== null && percent >= config.warnAtPercent) return { kind: "warn", percent } as const;
}

type Choice = { interactive: boolean; guidance?: string } | "mute" | "send";

export async function askForGuidance(ctx: ExtensionContext) {
    const guidance = await ctx.ui.editor("What should Treebase keep for your next task?");
    return guidance?.trim() ? guidance : undefined;
}

export async function chooseRewrite(ctx: ExtensionContext, event: InputEvent, percent: number): Promise<Choice> {
    const mute = "Continue and don’t ask again until the next compaction";
    const guide = "Compact with my instructions";
    const automatic = "Compact automatically";
    const pick = "Choose entries in /treebase";
    const options = ["Continue without compacting", mute, guide, automatic];
    if (ctx.mode === "tui") options.push(pick);
    const choice = await ctx.ui.select(`Context is ${Math.round(percent)}% full. Compact before sending?`, options);
    switch (choice) {
        case mute: return "mute";
        case guide: {
            const guidance = await askForGuidance(ctx);
            return guidance ? { interactive: false, guidance } : "send";
        }
        case automatic: return { interactive: false, guidance: event.text || "The next user message contains an attachment." };
        case pick: return { interactive: true };
        default: return "send";
    }
}
