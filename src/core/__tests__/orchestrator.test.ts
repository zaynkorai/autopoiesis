import { describe, it, expect, vi } from "vitest";
import { runFullSimulation } from "../../orchestrator.js";
import { ActorAgent } from "../../agents/actor.js";
import { Critic } from "../../agents/critic.js";
import { Mutator } from "../../agents/mutator.js";
import { Provisioner } from "../../agents/provisioner.js";
import { SqliteDatabase } from "../../memory/sqlite.js";
import type { VectorMemory } from "../../memory/vector.js";
import { FrameworkConfig } from "../../schemas/config.js";
import { GenericStateObject } from "../../schemas/state.js";
import type { LLMClient } from "../../llm/client.js";
import type { NewAgentProvisioning } from "../../schemas/meta.js";

function makeMockActor(id: string, proposeResolution = false): ActorAgent {
    const actor = new ActorAgent({
        archetypeId: id,
        immutableCore: `Core ${id}`,
        mutableStrategy: `Strategy ${id}`,
        llmClient: {} as LLMClient,
    });
    const mockPropose = vi.fn().mockResolvedValue({
        proposal: {
            internal_monologue: `Thought by ${id}`,
            public_dialogue: `Dialogue by ${id}`,
            state_mutations: [],
            propose_resolution: proposeResolution,
            abort_episode: false,
        },
        tokenUsage: 50,
    });
    actor.proposeAction = mockPropose;
    actor.withMutatedStrategy = (newStrategy: string) => {
        const mutated = makeMockActor(id, proposeResolution);
        mutated.mutableStrategy = newStrategy;
        mutated.systemPrompt = `${actor.immutableCore}\n${newStrategy}`;
        return mutated;
    };
    return actor;
}

function makeMockVectorMemory() {
    const entries: Array<{ id: string; document: string; metadata: Record<string, unknown> }> = [];
    const vectorMemory = {
        add: vi.fn().mockImplementation(async (entry) => {
            entries.push(entry);
        }),
        query: vi.fn().mockImplementation(async () => ({
            ids: [entries.map((e) => e.id)],
            documents: [entries.map((e) => e.document)],
            metadatas: [entries.map((e) => e.metadata)],
        })),
        count: vi.fn().mockImplementation(async () => entries.length),
        prune: vi.fn().mockResolvedValue(undefined),
    } as unknown as VectorMemory;
    return { vectorMemory, entries };
}

describe("Orchestrator Implementation Completeness", () => {
    it("persists generations, profiles, episodes, action logs, and prunes via SQLite + VectorMemory", async () => {
        const db = new SqliteDatabase(":memory:");
        const { vectorMemory, entries } = makeMockVectorMemory();

        const config = FrameworkConfig.parse({
            max_turns_per_episode: 2,
            epoch_size: 2,
            shadow_trial_count: 2,
            mutation_variants: 2,
            max_generations: 1,
            creation_patience: 5,
            require_human_approval_for_creation: false,
        });

        const initialState = GenericStateObject.parse({
            current_speaker_id: "agent_a",
            variables: { global_tension_level: 5 },
        });

        const llmClient = {
            generateText: vi.fn().mockResolvedValue({ text: "summary", tokenUsage: 10 }),
            generateObject: vi.fn().mockResolvedValue({
                object: {
                    variants: [
                        {
                            variant_id: "v1",
                            strategy_text: "Try collaborative framing",
                            hyperparameters: { temperature: 0.7, frequency_penalty: 0.1 },
                        },
                        {
                            variant_id: "v2",
                            strategy_text: "Try assertive leverage",
                            hyperparameters: { temperature: 0.8, frequency_penalty: 0.2 },
                        },
                    ],
                },
                tokenUsage: 20,
            }),
        } as unknown as LLMClient;

        const judge = Object.create(Critic.prototype) as Critic;
        judge.evaluate = vi.fn().mockResolvedValue({
            scores: { agent_a: -2, agent_b: -1 },
            rationales: { agent_a: "Failed to gain leverage", agent_b: "Stalled" },
        });

        const mutator = new Mutator("Mutator prompt", llmClient);
        const provisioner = new Provisioner("Provisioner prompt", llmClient);

        await runFullSimulation({
            config,
            initialState,
            agents: {
                agent_a: makeMockActor("agent_a"),
                agent_b: makeMockActor("agent_b"),
            },
            judge,
            mutator,
            provisioner,
            llmClient,
            db,
            vectorMemory,
            maxGenerations: 1,
        });

        // Verify SQLite relational persistence
        const gens = db.raw.prepare("SELECT * FROM Generations").all();
        const profiles = db.raw.prepare("SELECT * FROM AgentProfiles").all();
        const mainEpisodes = db.raw
            .prepare("SELECT * FROM Episodes WHERE is_shadow_trial = 0")
            .all();
        const shadowEpisodes = db.raw
            .prepare("SELECT * FROM Episodes WHERE is_shadow_trial = 1")
            .all();
        const actionLogs = db.raw.prepare("SELECT * FROM ActionLogs").all();

        expect(gens).toHaveLength(1);
        expect(profiles).toHaveLength(2);
        expect(mainEpisodes).toHaveLength(2);
        expect(shadowEpisodes.length).toBeGreaterThan(0);
        expect(actionLogs.length).toBeGreaterThanOrEqual(4);

        // Verify VectorMemory received failing episodes, was queried by Mutator, archived failed variants, and pruned
        expect(entries.length).toBeGreaterThan(0);
        expect(vectorMemory.query).toHaveBeenCalled();
        expect(vectorMemory.prune).toHaveBeenCalledTimes(1);

        db.close();
    });

    it("enforces creation_cooldown_generations and persists CreatedAgents across generations", async () => {
        const db = new SqliteDatabase(":memory:");
        const { vectorMemory } = makeMockVectorMemory();

        const config = FrameworkConfig.parse({
            max_turns_per_episode: 2,
            epoch_size: 2,
            shadow_trial_count: 5,
            mutation_variants: 1,
            max_generations: 3,
            creation_patience: 1,
            creation_cooldown_generations: 3,
            improvement_margin: 0.5,
            acceptance_lcb_lambda: 0.5,
            acceptance_p_value_threshold: 0.05,
            require_human_approval_for_creation: false,
        });

        const initialState = GenericStateObject.parse({
            current_speaker_id: "agent_a",
            variables: { global_tension_level: 5 },
        });

        const brokerSpec: NewAgentProvisioning = {
            agent_id: "broker_01",
            archetype: "broker",
            turn_injection_logic: "speak_every_1_turns",
            system_prompt: "Neutral broker",
            core_goals: ["Mediate"],
            permissions: {
                can_modify_fields: ["subsidies"],
                cannot_modify_fields: [],
                can_abort_episode: false,
                can_propose_resolution: false,
                max_state_mutations_per_turn: 1,
            },
            design_rationale: "Break deadlock",
        };

        const llmClient = {
            generateText: vi.fn().mockResolvedValue({ text: "summary", tokenUsage: 10 }),
            generateObject: vi.fn().mockResolvedValue({
                object: {
                    internal_monologue: "Broker thought",
                    public_dialogue: "Broker speaks",
                    state_mutations: [],
                    propose_resolution: false,
                    abort_episode: false,
                },
                tokenUsage: 20,
            }),
        } as unknown as LLMClient;

        const judge = Object.create(Critic.prototype) as Critic;
        judge.evaluate = vi.fn().mockImplementation(async (_init, _final, transcript) => {
            // Return high scores when broker_01 participates, low scores otherwise
            const hasBroker = (transcript as Array<{ speakerId: string }>).some(
                (t) => t.speakerId === "broker_01",
            );
            return {
                scores: hasBroker
                    ? { agent_a: 4, agent_b: 4 }
                    : { agent_a: -2, agent_b: -2 },
                rationales: { agent_a: "eval", agent_b: "eval" },
            };
        });

        // Mutator always fails so plateau triggers on Gen 0
        const mutator = new Mutator("Mutator", llmClient);
        mutator.evolve = vi.fn().mockImplementation(async () => {
            mutator.plateauCounter++;
            return null;
        });

        const provisioner = Object.create(Provisioner.prototype) as Provisioner;
        provisioner.designAgent = vi.fn().mockResolvedValue(brokerSpec);

        const createdCallback = vi.fn();
        const turnSpeakers: string[] = [];

        await runFullSimulation({
            config,
            initialState,
            agents: {
                agent_a: makeMockActor("agent_a"),
                agent_b: makeMockActor("agent_b"),
            },
            judge,
            mutator,
            provisioner,
            llmClient,
            db,
            vectorMemory,
            maxGenerations: 3,
            onAgentCreated: createdCallback,
            onTurnComplete: (speakerId) => turnSpeakers.push(speakerId),
        });

        // Provisioner triggers once on Gen 0, then is blocked by cooldown (3 gens) on Gen 1 and Gen 2
        expect(provisioner.designAgent).toHaveBeenCalledTimes(1);
        expect(createdCallback).toHaveBeenCalledWith("broker_01", "broker");

        // Created agent is persisted in SQLite as 'active'
        const activeCreated = db.getActiveCreatedAgents();
        expect(activeCreated).toHaveLength(1);

        // Broker actually participates in subsequent generations (re-mounted with turn_injection_logic)
        expect(turnSpeakers).toContain("broker_01");

        db.close();
    });
});
