import { describe, it, expect, vi } from "vitest";
import {
    buildTriageContext,
    classifyStateFields,
    pruneMonologues,
    summarizeDeepHistory,
} from "../context.js";
import { EnvironmentManager } from "../environment.js";
import { ActorAgent } from "../../agents/actor.js";
import { FrameworkConfig } from "../../schemas/config.js";
import { GenericStateObject } from "../../schemas/state.js";
import type { ActionLogEntry } from "../../agents/capitalizer.js";
import type { LLMClient } from "../../llm/client.js";

function makeLogs(count: number): ActionLogEntry[] {
    return Array.from({ length: count }, (_, i) => ({
        turn: i,
        speakerId: i % 2 === 0 ? "agent_a" : "agent_b",
        internal_monologue: `Thought ${i} by ${i % 2 === 0 ? "agent_a" : "agent_b"}`,
        public_dialogue: `Public statement on turn ${i}`,
        state_mutations: i === 0 ? [{ action: "add", path: "old_field", value: 1 }] : [],
    }));
}

describe("Context Management & Summarization", () => {
    it("partitions logs into Tier 2 (last 3), Tier 3 (4-10), and Tier 4 (>10)", () => {
        const logs = makeLogs(14);
        const triage = buildTriageContext(logs, "agent_a");

        expect(triage.recentTurns).toHaveLength(3);
        expect(triage.recentTurns[0].turn).toBe(11);
        expect(triage.condensedRecent).toHaveLength(7);
        expect(triage.condensedRecent[0]).toContain("Turn 4:");
        expect(triage.deepHistorySummary).toContain("Turns 0-3");
        expect(triage.deepHistorySummary).toContain("old_field");
    });

    it("uses LLMClient when summarizing deep history and falls back on error", async () => {
        const logs = makeLogs(4);
        const mockLLM = {
            generateText: vi.fn().mockResolvedValue({
                text: "Key commitment: old_field set to 1. Tension steady.",
                tokenUsage: 50,
            }),
        } as unknown as LLMClient;

        const summary = await summarizeDeepHistory(logs, "", mockLLM);
        expect(summary).toBe("Key commitment: old_field set to 1. Tension steady.");
        expect(mockLLM.generateText).toHaveBeenCalledTimes(1);

        const failingLLM = {
            generateText: vi.fn().mockRejectedValue(new Error("API timeout")),
        } as unknown as LLMClient;
        const fallback = await summarizeDeepHistory(logs, "Prev.", failingLLM);
        expect(fallback).toContain("Prev.");
        expect(fallback).toContain("Turns 0-3");
    });

    it("classifies hot (<=2), warm (<=10), and cold (>10) state fields", () => {
        const logs: ActionLogEntry[] = [
            { turn: 0, speakerId: "a", state_mutations: [{ path: "cold_key" }] },
            { turn: 7, speakerId: "a", state_mutations: [{ path: "warm_key" }] },
            { turn: 11, speakerId: "a", state_mutations: [{ path: "hot_key" }] },
        ];
        const classified = classifyStateFields(logs, 12);
        expect(classified.hot).toEqual(["hot_key"]);
        expect(classified.warm).toEqual(["warm_key"]);
        expect(classified.cold).toEqual(["cold_key"]);
    });

    it("prunes internal monologues to only the speaker's last 2 entries", () => {
        const logs = makeLogs(10);
        const monologuesA = pruneMonologues(logs, "agent_a");
        expect(monologuesA).toEqual(["Thought 6 by agent_a", "Thought 8 by agent_a"]);
    });

    it("wires triage context into EnvironmentManager while preserving raw logs for Judge", async () => {
        const config = FrameworkConfig.parse({
            max_turns_per_episode: 15,
            summarization_frequency: 5,
            max_episode_tokens: 100000,
        });
        const state = GenericStateObject.parse({
            current_speaker_id: "agent_a",
            variables: { global_tension_level: 5 },
        });
        const env = new EnvironmentManager(state, config);
        env.turnOrder = ["agent_a", "agent_b"];

        const summarizerLLM = {
            generateText: vi.fn().mockResolvedValue({
                text: "Compressed deep history summary.",
                tokenUsage: 25,
            }),
        } as unknown as LLMClient;
        env.setSummarizer(summarizerLLM);

        const summarizedEvents: number[] = [];
        env.on("context:summarized", ({ prunedCount }) => summarizedEvents.push(prunedCount));

        const seenPayloads: Array<Record<string, unknown>> = [];
        const makeMockActor = (id: string): ActorAgent => {
            const actor = Object.create(ActorAgent.prototype) as ActorAgent;
            Object.defineProperty(actor, "id", { value: id });
            actor.proposeAction = vi.fn().mockImplementation(async (payload) => {
                seenPayloads.push(payload as Record<string, unknown>);
                return {
                    proposal: {
                        internal_monologue: `Secret ${id} turn ${payload.turn_number}`,
                        public_dialogue: `Say ${id} turn ${payload.turn_number}`,
                        state_mutations:
                            payload.turn_number === 0
                                ? [{ action: "add", path: "stale_clause", value: "v1" }]
                                : [],
                        propose_resolution: false,
                        abort_episode: false,
                    },
                    tokenUsage: 100,
                };
            });
            actor.appendRetryContext = vi.fn();
            return actor;
        };

        const [, rawLogs] = await env.runEpisode({
            agent_a: makeMockActor("agent_a"),
            agent_b: makeMockActor("agent_b"),
        });

        // Raw logs must be preserved intact for Critic evaluation
        expect(rawLogs).toHaveLength(15);
        expect(rawLogs[0].token_usage).toBe(100);
        // Summarization event fired on turn 15 (15 - 10 = 5 newly aged logs)
        expect(summarizedEvents.length).toBeGreaterThan(0);

        // On the final turn (turn 14), actor sees Tier 2 (3 turns), Tier 3 (7 turns), Tier 4 summary,
        // only its own last 2 monologues, and stale_clause archived as cold (>10 turns untouched)
        const lastPayload = seenPayloads[seenPayloads.length - 1];
        expect((lastPayload.public_transcript as unknown[]).length).toBe(3);
        expect((lastPayload.recent_history_summary as unknown[]).length).toBe(7);
        expect(typeof lastPayload.deep_history_summary).toBe("string");
        expect(lastPayload.own_recent_monologues).toEqual([
            "Secret agent_a turn 10",
            "Secret agent_a turn 12",
        ]);
        expect(lastPayload.archived_state_fields).toContain("stale_clause");
        expect(
            (lastPayload.proposed_state_object as Record<string, unknown>).stale_clause,
        ).toBeUndefined();
    });
});
