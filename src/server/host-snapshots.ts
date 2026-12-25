import type { GoogleRequestBody, OpenAIRequestBody } from "acp-kernel/wire";

export function snapshotKind(value: string) {
    const text = value.trim();
    if (/^<command_sessions>(?:none|running [^<>]+|exited; poll to collect [^<>]+)<\/command_sessions>$/.test(text)) return "exec.command_sessions";
    if (text.startsWith("<skills_instructions>") && text.includes("### Available skills")
        && text.indexOf("</skills_instructions>") === text.length - "</skills_instructions>".length) return "host_skills.instructions";
    return undefined;
}

// Scope state to one complete request. Provider switches can replay older snapshots.
export function pruneHostSnapshots(body: unknown, protocol: "google" | "openai"): void {
    const seen = new Set<string>();
    function stale(text: unknown): boolean {
        if (typeof text !== "string") return false;
        const kind = snapshotKind(text);
        if (!kind) return false;
        if (seen.has(kind)) return true;
        seen.add(kind);
        return false;
    }
    function pruneParts<T extends object>(parts: T[]): T[] {
        return parts.slice().reverse().filter(part => {
            if (!part || typeof part !== "object" || !("text" in part)) return true;
            if ("type" in part && part.type !== "text") return true;
            return Object.keys(part).some(k => k !== "text" && k !== "type") || !stale(part.text);
        }).reverse();
    }
    if (protocol === "google") {
        const system = (body as GoogleRequestBody).systemInstruction;
        if (Array.isArray(system?.parts)) system.parts = pruneParts(system.parts);
        return;
    }
    const request = body as OpenAIRequestBody;
    if (!Array.isArray(request.messages)) return;
    const kept: typeof request.messages = [];
    for (const msg of request.messages.slice().reverse()) {
        if ((msg?.role === "system" || msg?.role === "developer") && Object.keys(msg).every(k => k === "role" || k === "content")) {
            if (Array.isArray(msg.content) && msg.content.length) {
                const content = pruneParts(msg.content);
                if (content.length) kept.push({ ...msg, content });
                continue;
            }
            if (stale(msg.content)) continue;
        }
        kept.push(msg);
    }
    request.messages = kept.reverse();
}
