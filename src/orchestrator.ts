/**
 * Orchestrator — The high-level generation loop.
 *
 * Implements the 4-phase framework lifecycle:
 *   1. Execution — run an Epoch of Episodes
 *   2. Evaluation — Judge scores each episode
 *   3. Mutation — Mutator evolves or archives strategies
 *   4. Creation — Provisioner designs new agents (if plateaued)
 *
 * @see docs/engineering_implementation.md §5 — Example Execution Script
 * @see docs/system_architecture.md §5 — High-Level Lifecycle
 */
import pLimit from "p-limit";
import { EnvironmentManager } from "./core/environment.js";
import { ActorAgent } from "./agents/actor.js";
import { Critic } from "./agents/critic.js";
import { Mutator } from "./agents/mutator.js";
import { Provisioner } from "./agents/provisioner.js";
import type { Explorer } from "./agents/explorer.js";
import type { Capitalizer, ActionLogEntry } from "./agents/capitalizer.js";
import type { TensionDisruptor, InformationDisruptor } from "./agents/disruptor.js";
import type { GenericStateObject } from "./schemas/state.js";
import type { FrameworkConfig } from "./schemas/config.js";
import type { NewAgentProvisioning as NewAgentProvisioningType } from "./schemas/meta.js";
import type { LLMClient } from "./llm/client.js";
import type { EpochResult } from "./agents/mutator.js";
import type { SqliteDatabase } from "./memory/sqlite.js";
import type { VectorMemory } from "./memory/vector.js";
import { mean, lowerConfidenceBound, mannWhitneyUTest } from "./core/statistics.js";

export interface OrchestratorOptions {
    config: FrameworkConfig;
    initialState: GenericStateObject;
    agents: Record<string, ActorAgent>;
    judge: Critic;
    mutator: Mutator;
    provisioner: Provisioner;
    llmClient: LLMClient;
    /** Optional SQLite database for relational logging, lineage, and retention pruning. */
    db?: SqliteDatabase;
    /** Optional VectorMemory (ChromaDB) for semantic failure retrieval and archival. */
    vectorMemory?: VectorMemory;
    explorer?: Explorer;
    capitalizer?: Capitalizer;
    tensionDisruptor?: TensionDisruptor;
    infoDisruptor?: InformationDisruptor;
    /** Maximum number of generations to run. Default: 100 */
    maxGenerations?: number;
    /** Callback for human-in-the-loop approval of Provisioner-created agents. */
    onCreationApproval?: (spec: object) => Promise<boolean>;
    /** Callback for logging/monitoring each generation. */
    onGenerationComplete?: (generation: number, results: EpochResult[]) => void;
    /** Callback for real-time turn completion logging. */
    onTurnComplete?: (speakerId: string, publicDialogue: string) => void;
    /** Callback for new agent creation logging. */
    onAgentCreated?: (agentId: string, archetype: string) => void;
    /** Callback for phase changes. */
    onPhaseChange?: (phase: string) => void;
}

/**
 * Run the full simulation lifecycle.
 *
 * @see docs/engineering_implementation.md §5 — Example Execution Script
 */
export async function runFullSimulation(options: OrchestratorOptions): Promise<void> {
    const {
        config,
        initialState,
        agents,
        judge,
        mutator,
        provisioner,
        llmClient,
        db,
        vectorMemory,
        explorer,
        capitalizer,
        tensionDisruptor,
        infoDisruptor,
        maxGenerations = config.max_generations,
        onCreationApproval,
        onGenerationComplete,
        onTurnComplete,
        onAgentCreated,
        onPhaseChange,
    } = options;

    // Attach VectorMemory to Mutator if provided at orchestrator level
    if (vectorMemory) {
        mutator.setVectorMemory(vectorMemory);
    }

    const primaryActorIds = Object.keys(agents);

    // Track the mutable agent references, created specs, and creation attempts
    const activeAgents = { ...agents };
    const createdAgentSpecs: NewAgentProvisioningType[] = [];
    const failedArchetypes: string[] = [];

    // Creation cooldown tracker (Enforced by docs/self_creation_mechanics.md §2 — Hard Limits)
    let lastCreationAttemptGen = -Infinity;

    // SQLite lineage tracking (Enforced by docs/data_and_memory_schemas.md §1)
    let parentGenerationId: string | undefined;
    const agentProfileIds: Record<string, string> = {};

    /**
     * Construct an EnvironmentManager with primary turnOrder, all active created agents
     * re-mounted (preserving permissions and turn_injection_logic), and Meta-Agents wired.
     */
    const createConfiguredEnv = (
        envConfig: FrameworkConfig,
        extraSpec?: NewAgentProvisioningType,
    ): { env: EnvironmentManager; mountedAgents: Record<string, ActorAgent> } => {
        const env = new EnvironmentManager(structuredClone(initialState), envConfig);
        env.turnOrder = [...primaryActorIds];
        env.setSummarizer(llmClient);

        if (capitalizer) env.setCapitalizer(capitalizer);
        if (tensionDisruptor) env.setTensionAgent(tensionDisruptor);
        if (infoDisruptor) env.setInfoDisruptor(infoDisruptor);

        const mountedAgents: Record<string, ActorAgent> = { ...activeAgents };
        for (const spec of createdAgentSpecs) {
            const mounted = env.mountAgent(spec, llmClient);
            mountedAgents[spec.agent_id] = mounted;
        }
        if (extraSpec) {
            const candidate = env.mountAgent(extraSpec, llmClient);
            mountedAgents[extraSpec.agent_id] = candidate;
        }

        return { env, mountedAgents };
    };

    /** Persist a completed episode and its turn-by-turn action logs to SQLite. */
    const persistEpisode = (
        generationId: string,
        finalState: GenericStateObject,
        transcript: ActionLogEntry[],
        scores: Record<string, number>,
        terminationReason: string,
        isShadowTrial: boolean,
    ): string | undefined => {
        if (!db || primaryActorIds.length < 2) return undefined;
        const agentAId = primaryActorIds[0];
        const agentBId = primaryActorIds[1];
        const profileA = agentProfileIds[agentAId];
        const profileB = agentProfileIds[agentBId];
        if (!profileA || !profileB) return undefined;

        const episodeId = db.insertEpisode({
            generationId,
            agentAProfileId: profileA,
            agentBProfileId: profileB,
            agentAScore: scores[agentAId] ?? 0,
            agentBScore: scores[agentBId] ?? 0,
            totalTurns: finalState.turn_number,
            terminationReason,
            finalStateSnapshot: finalState,
            isShadowTrial,
        });

        for (const log of transcript) {
            db.insertActionLog({
                episodeId,
                turnNumber: log.turn,
                speakerId: log.speakerId,
                internalMonologue: log.internal_monologue,
                publicDialogue: log.public_dialogue,
                stateMutations: Array.isArray(log.state_mutations)
                    ? (log.state_mutations as object[])
                    : [],
                proposeResolution: Boolean(log.propose_resolution),
                abortEpisode: Boolean(log.abort_episode),
                tokenUsage: typeof log.token_usage === "number" ? log.token_usage : 0,
            });
        }
        return episodeId;
    };

    /** Run retention pruning at end of generation (docs/data_and_memory_schemas.md §5). */
    const runRetentionPruning = async (): Promise<void> => {
        if (db) {
            db.pruneOldData();
        }
        if (vectorMemory) {
            try {
                await vectorMemory.prune();
            } catch {
                // Non-fatal if vector store is unavailable
            }
        }
    };

    for (let generation = 0; generation < maxGenerations; generation++) {
        const currentGenerationId = db ? db.insertGeneration(parentGenerationId) : `gen_${generation}`;

        // Persist initial human-authored agent profiles on generation 0
        if (db && generation === 0) {
            for (const actorId of primaryActorIds) {
                const actor = activeAgents[actorId];
                agentProfileIds[actorId] = db.insertAgentProfile({
                    generationId: currentGenerationId,
                    archetype: "primary_actor",
                    systemPrompt: actor.systemPrompt,
                    createdBy: "human",
                });
            }
        }

        // --- Phase 1: Run an Epoch ---
        onPhaseChange?.(`Gen ${generation}: Execution Phase`);
        // Enforced by docs/system_architecture.md §5 — Execution Phase
        const epochResults: EpochResult[] = [];
        const limit = pLimit(config.max_concurrency ?? 5);

        const episodePromises = Array.from({ length: config.epoch_size }).map((_, idx) =>
            limit(async () => {
                const { env, mountedAgents } = createConfiguredEnv(config);

                // Wire real-time logging callbacks
                if (onTurnComplete) {
                    env.on("turn:complete", ({ speakerId, proposal }) => {
                        onTurnComplete(speakerId, proposal.public_dialogue);
                    });
                }
                if (onAgentCreated) {
                    env.on("agent:created", ({ spec }) => {
                        onAgentCreated(spec.agent_id, spec.archetype);
                    });
                }

                const [finalState, transcript] = await env.runEpisode(mountedAgents);
                const evaluation = await judge.evaluate(
                    initialState,
                    finalState,
                    transcript,
                );

                const episodeId = persistEpisode(
                    currentGenerationId,
                    finalState,
                    transcript,
                    evaluation.scores,
                    env.terminationReason,
                    false,
                );

                // Archive failing episode outcomes to VectorMemory for semantic retrieval
                // Enforced by docs/data_and_memory_schemas.md §2 — The Embedded Strategy Object
                if (vectorMemory) {
                    for (const actorId of primaryActorIds) {
                        const score = evaluation.scores[actorId] ?? 0;
                        if (score < 0) {
                            try {
                                await vectorMemory.add({
                                    id: `${episodeId ?? `ep_${generation}_${idx}`}_${actorId}`,
                                    document: `Agent ${actorId} strategy "${activeAgents[actorId]?.mutableStrategy ?? ""}" resulted in ${env.terminationReason} with score ${score}. Rationale: ${evaluation.rationales[actorId] ?? ""}`,
                                    metadata: {
                                        episode_id: episodeId ?? `ep_${generation}_${idx}`,
                                        generation_id: currentGenerationId,
                                        agent_archetype: actorId,
                                        tactical_classification: env.terminationReason,
                                        judge_score: score,
                                        termination_reason: env.terminationReason,
                                    },
                                });
                            } catch {
                                // Non-fatal if vector store is unavailable
                            }
                        }
                    }
                }

                return [finalState, evaluation.scores, env.terminationReason] as EpochResult;
            })
        );
        epochResults.push(...(await Promise.all(episodePromises)));

        onGenerationComplete?.(generation, epochResults);

        const allAgreed = epochResults.every(r => r[2] === "agreement");
        if (allAgreed) {
            onPhaseChange?.(`Gen ${generation}: Equilibrium Reached (All episodes reached agreement)`);
            await runRetentionPruning();
            parentGenerationId = currentGenerationId;
            break;
        }

        // --- Phase 2: Self-Improvement (Mutate) ---
        onPhaseChange?.(`Gen ${generation}: Mutation & Shadow Trials`);
        // Enforced by docs/system_architecture.md §5 — Mutation Phase
        // Evolve all primary actors in parallel to eliminate O(N) bottleneck
        let anyMutationSucceeded = false;

        const mutationPromises = primaryActorIds.map(async (primaryActorId) => {
            const primaryAgent = activeAgents[primaryActorId];
            if (!primaryAgent) return null;

            const runShadowTrial = async (variant: ActorAgent, isFastPrune?: boolean): Promise<number[]> => {
                const trialCount = isFastPrune ? 3 : config.shadow_trial_count;
                const trialConfig = isFastPrune
                    ? { ...config, max_turns_per_episode: 3 }
                    : config;

                const trialPromises = Array.from({ length: trialCount }).map(() =>
                    limit(async () => {
                        const { env: shadowEnv, mountedAgents } = createConfiguredEnv(
                            trialConfig as FrameworkConfig,
                        );
                        const shadowAgents = { ...mountedAgents, [primaryActorId]: variant };
                        const [finalState, transcript] = await shadowEnv.runEpisode(shadowAgents);
                        const eval_ = await judge.evaluate(initialState, finalState, transcript);
                        persistEpisode(
                            currentGenerationId,
                            finalState,
                            transcript,
                            eval_.scores,
                            shadowEnv.terminationReason,
                            true,
                        );
                        return eval_.scores[primaryActorId] ?? 0;
                    })
                );
                return Promise.all(trialPromises);
            };

            const newAgent = await mutator.evolve(primaryAgent, epochResults, config, runShadowTrial);
            return { primaryActorId, newAgent };
        });

        const mutationResults = await Promise.all(mutationPromises);
        for (const res of mutationResults) {
            if (res && res.newAgent) {
                activeAgents[res.primaryActorId] = res.newAgent;
                anyMutationSucceeded = true;

                if (db) {
                    agentProfileIds[res.primaryActorId] = db.insertAgentProfile({
                        generationId: currentGenerationId,
                        archetype: "primary_actor",
                        systemPrompt: res.newAgent.systemPrompt,
                        createdBy: "mutator",
                    });
                }
            }
        }

        if (anyMutationSucceeded) {
            await runRetentionPruning();
            parentGenerationId = currentGenerationId;
            continue; // Mutation succeeded for at least one agent; skip creation
        }

        // --- Phase 3: Self-Creation (if plateau detected and cooldown elapsed) ---
        onPhaseChange?.(`Gen ${generation}: Self-Creation Phase`);
        // Enforced by docs/system_architecture.md §5 — Creation Phase
        // Enforced by docs/self_creation_mechanics.md §2 — Hard Limits (Cooldown Period)
        const cooldownElapsed =
            generation - lastCreationAttemptGen >= config.creation_cooldown_generations;

        if (mutator.isPlateaued(config.creation_patience) && cooldownElapsed) {
            lastCreationAttemptGen = generation;

            // Query semantic memory for deadlock context if available
            // Enforced by docs/self_creation_mechanics.md §2 — Phase 1: Architectural Analysis
            let semanticMemoryContext: object[] | undefined;
            if (vectorMemory) {
                try {
                    const queryResult = await vectorMemory.query({
                        queryText: `Structural deadlock in generation ${generation} with variables ${JSON.stringify(initialState.variables)}`,
                        nResults: 5,
                        where: { judge_score: { $lt: 0 } },
                    });
                    const docs = queryResult.documents[0] ?? [];
                    const metas = queryResult.metadatas[0] ?? [];
                    semanticMemoryContext = docs
                        .map((doc, i) => ({ document: doc, metadata: metas[i] }))
                        .filter((item) => item.document !== null);
                } catch {
                    // Non-fatal if vector store is unavailable
                }
            }

            const newAgentSpec = await provisioner.designAgent(
                initialState,
                epochResults,
                failedArchetypes,
                semanticMemoryContext,
            );

            // Human-in-the-loop gate
            // Enforced by docs/safety_and_sandboxing.md §3 — HITL for Creation
            if (config.require_human_approval_for_creation) {
                const approved = onCreationApproval
                    ? await onCreationApproval(newAgentSpec)
                    : false;
                if (!approved) {
                    if (db) {
                        const profileId = db.insertAgentProfile({
                            generationId: currentGenerationId,
                            archetype: "created_agent",
                            systemPrompt: newAgentSpec.system_prompt,
                            createdBy: "creator",
                        });
                        db.insertCreatedAgent({
                            triggerGenerationId: currentGenerationId,
                            agentProfileId: profileId,
                            archetypeDesigned: newAgentSpec.archetype,
                            designRationale: newAgentSpec.design_rationale,
                            status: "pending_approval",
                        });
                    }
                    await runRetentionPruning();
                    parentGenerationId = currentGenerationId;
                    continue;
                }
            }

            // Phase 3b: The Shadow Test
            const baselinePrimaryScores = epochResults.map((result) => {
                const primaryScores = Object.entries(result[1])
                    .filter(([id]) => agents[id])
                    .map(([_, score]) => score);
                return mean(primaryScores);
            });
            const baseAvg = mean(baselinePrimaryScores);

            const shadowTrialPromises = Array.from({ length: config.shadow_trial_count }).map(() =>
                limit(async () => {
                    const { env, mountedAgents } = createConfiguredEnv(config, newAgentSpec);
                    const [finalState, transcript] = await env.runEpisode(mountedAgents);
                    const eval_ = await judge.evaluate(initialState, finalState, transcript);
                    persistEpisode(
                        currentGenerationId,
                        finalState,
                        transcript,
                        eval_.scores,
                        env.terminationReason,
                        true,
                    );
                    // For shadow testing a new agent, we still evaluate against the primary actors' success
                    const primaryScores = Object.entries(eval_.scores)
                        .filter(([id]) => agents[id])
                        .map(([_, score]) => score);
                    return primaryScores.reduce((s, score) => s + score, 0) / primaryScores.length;
                })
            );

            const shadowScores = await Promise.all(shadowTrialPromises);
            const shadowLcb = lowerConfidenceBound(shadowScores, config.acceptance_lcb_lambda);
            const pValue = mannWhitneyUTest(shadowScores, baselinePrimaryScores).pValue;
            const scoreDelta = shadowLcb - baseAvg;

            const createdProfileId = db
                ? db.insertAgentProfile({
                      generationId: currentGenerationId,
                      archetype: "created_agent",
                      systemPrompt: newAgentSpec.system_prompt,
                      createdBy: "creator",
                  })
                : undefined;

            if (
                shadowLcb > baseAvg + config.improvement_margin &&
                pValue < config.acceptance_p_value_threshold
            ) {
                const { env } = createConfiguredEnv(config);
                const newAgent = env.mountAgent(newAgentSpec, llmClient);
                activeAgents[newAgentSpec.agent_id] = newAgent;
                createdAgentSpecs.push(newAgentSpec);
                mutator.plateauCounter = 0;

                if (onAgentCreated) {
                    onAgentCreated(newAgentSpec.agent_id, newAgentSpec.archetype);
                }

                if (db && createdProfileId) {
                    agentProfileIds[newAgentSpec.agent_id] = createdProfileId;
                    db.insertCreatedAgent({
                        triggerGenerationId: currentGenerationId,
                        agentProfileId: createdProfileId,
                        archetypeDesigned: newAgentSpec.archetype,
                        designRationale: newAgentSpec.design_rationale,
                        shadowTrialScoreDelta: scoreDelta,
                        status: "active",
                    });
                }
            } else {
                failedArchetypes.push(newAgentSpec.archetype);

                if (db && createdProfileId) {
                    db.insertCreatedAgent({
                        triggerGenerationId: currentGenerationId,
                        agentProfileId: createdProfileId,
                        archetypeDesigned: newAgentSpec.archetype,
                        designRationale: newAgentSpec.design_rationale,
                        shadowTrialScoreDelta: scoreDelta,
                        status: "terminated",
                    });
                }

                // Log failed archetype to Semantic Memory (docs/self_creation_mechanics.md §4)
                if (vectorMemory) {
                    try {
                        await vectorMemory.add({
                            id: `failed_archetype_${newAgentSpec.agent_id}_${generation}`,
                            document: `Created agent archetype "${newAgentSpec.archetype}" failed shadow test (LCB ${shadowLcb.toFixed(2)} vs baseline ${baseAvg.toFixed(2)}). Rationale: ${newAgentSpec.design_rationale}`,
                            metadata: {
                                generation_id: currentGenerationId,
                                agent_archetype: newAgentSpec.archetype,
                                tactical_classification: "failed_created_agent",
                                judge_score: Math.round(mean(shadowScores)),
                                termination_reason: "shadow_test_rejected",
                            },
                        });
                    } catch {
                        // Non-fatal if vector store is unavailable
                    }
                }
            }
        }

        // --- Explorer sweep (periodic) ---
        // Enforced by docs/explorer_agent.md §6 — Cron-based trigger
        if (explorer && generation % config.scout_sweep_interval_generations === 0) {
            const hypotheses = await explorer.scan();

            (initialState as GenericStateObject).scout_hypotheses = hypotheses.map((h) => ({
                title: h.title,
                feasibility_score: h.feasibility_score,
                disruption_target: h.disruption_target,
            }));
        }

        await runRetentionPruning();
        parentGenerationId = currentGenerationId;
    }
}
