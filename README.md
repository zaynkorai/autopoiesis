<div align="center">

# Autopoiesis

**A TypeScript framework for building self-improving, self-creating multi-agent LLM systems.**

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](./package.json)
[![License: ISC](https://img.shields.io/badge/license-ISC-green.svg)](#license)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-10.12-F69220.svg?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Tests: Vitest](https://img.shields.io/badge/tests-vitest-6E9F18.svg?logo=vitest&logoColor=white)](https://vitest.dev/)

[Overview](#overview) · [Quick Start](#quick-start) · [CLI](#cli-reference) · [Library API](#library-api) · [Documentation](#documentation-index) · [Contributing](#contributing)

</div>

---

## Overview

The name comes from *autopoiesis*: a system that produces and maintains itself. Autopoiesis provides an event-driven engine in which adversarial LLM agents negotiate under conflicting goals, are scored by a Judge, rewrite their own strategies through a statistically gated Actor-Critic loop, and, when the system deadlocks, design and provision entirely new agents.

The repository contains two components:

| Component | Description |
| :--- | :--- |
| **Generic Framework** | A domain-agnostic engine for high-stakes, multi-agent environments where agents reflect, adapt, and autonomously architect new agents to break systemic deadlocks. |
| **US-Iran Case Study** | A geopolitical benchmark built on the framework to measure its effectiveness in a highly polarized, adversarial setting ([`scenarios/us-iran-tensions.json`](./scenarios/us-iran-tensions.json)). |

## Key Capabilities

- **Self-improvement** — The Mutator proposes strategy variants; changes are promoted only after shadow trials and Mann-Whitney U validation, keeping performance monotonically non-decreasing.
- **Self-creation** — The Provisioner detects deadlocks and designs new agent archetypes, bounded by permission and agent-count limits.
- **Schema-first contracts** — Every proposal, evaluation, and state mutation is validated with Zod. Invalid output penalizes the agent's turn instead of crashing the run.
- **Application-layer safety** — No `eval()`, strict permission enforcement, cost ceilings, and a dedicated security test suite.
- **Provider-agnostic** — OpenAI, Google, and Anthropic through the Vercel AI SDK, selectable per run.
- **Persistent memory** — SQLite episode storage with ChromaDB vector retrieval for strategy recall.
- **Context management** — Tiered summarization and monologue pruning to control context-window pressure.
- **No-code scenarios** — Define actors, initial state, and run parameters in JSON and execute from the CLI.

## Architecture

```mermaid
flowchart LR
    S["Scenario / Config"] --> O["Orchestrator"]
    O --> E["EnvironmentManager"]
    E <--> A["Actors"]
    E <--> D["Disruptors"]
    E --> J["Judge (Critic)"]
    J --> M["Mutator"]
    J --> P["Provisioner"]
    X["Explorer / Capitalizer"] -.-> E
    M --> MEM[("SQLite + ChromaDB")]
    P --> E
```

| Role | Class | Responsibility |
| :--- | :--- | :--- |
| Actor | `ActorAgent` | Negotiates on behalf of a stakeholder using an immutable core and a mutable strategy. |
| Disruptor | `TensionDisruptor`, `InformationDisruptor` | Injects external pressure and information shocks. |
| Judge | `Critic` | Scores episodes on the discrete `-5` to `+5` rubric. |
| Mutator | `Mutator` | Generates and validates strategy improvements. |
| Provisioner | `Provisioner` | Designs and provisions new agents to resolve deadlocks. |
| Explorer | `Explorer` | Researches convergence hypotheses outside the negotiation. |
| Capitalizer | `Capitalizer` | Detects hidden overlaps in agents' internal monologues. |

See [System Architecture](./docs/system_architecture.md) for the full 8-step execution loop.

## Quick Start

### Prerequisites

- Node.js 20 or later
- pnpm 10 or later
- An API key for at least one supported LLM provider

### Installation

```bash
git clone git@github.com:zaynkorai/us-iran.git autopoiesis
cd autopoiesis
pnpm install
pnpm build
pnpm link --global   # optional: exposes the `poiesis` CLI
```

### Configuration

Create a `.env` file in the project root:

```bash
# Provider credentials (set the one you use)
OPENAI_API_KEY=
GOOGLE_GENERATIVE_AI_API_KEY=
ANTHROPIC_API_KEY=

# Optional defaults
AUTOPOIESIS_PROVIDER=openai     # openai | google | anthropic
AUTOPOIESIS_MODEL=gpt-5-nano
```

Model resolution order: CLI flag → environment variable → provider default.

| Provider | Default model |
| :--- | :--- |
| `openai` | `gpt-5-nano` |
| `google` | `gemini-1.5-pro` |
| `anthropic` | `claude-3-5-sonnet-latest` |

All framework configuration fields, defaults, and override precedence are documented in the [Configuration Reference](./docs/configuration_reference.md).

### Run the Benchmark

```bash
poiesis simulate --scenario scenarios/us-iran-tensions.json
```

## CLI Reference

| Command | Description |
| :--- | :--- |
| `poiesis init [-y]` | Scaffold a new Autopoiesis project in the current directory. |
| `poiesis run` | Run the simulation defined by the local project (`index.js`). |
| `poiesis simulate [options]` | Run a no-code simulation from a scenario file. |

**`simulate` options**

| Option | Default | Description |
| :--- | :--- | :--- |
| `-s, --scenario <path>` | — | Path to the scenario JSON file. |
| `--provider <provider>` | env / `openai` | LLM provider override (`openai`, `google`, `anthropic`). |
| `--model <model>` | env / provider default | LLM model override. |
| `--max-generations <n>` | scenario config | Override max generations for this run. |
| `--db <path>` | `sisc.sqlite` | SQLite persistence path. Use `:memory:` for an in-memory run. |
| `-y, --yes` | — | Skip the confirmation prompt. |

### Scenario Format

```json
{
  "name": "US vs Iran Nuclear Escalation",
  "description": "...",
  "context": "...",
  "initialState": { "variables": { "global_tension_level": 8 } },
  "actors": [
    { "id": "usa", "name": "United States", "role": "...", "personality": "...", "immutableCore": "..." }
  ],
  "config": {
    "epoch_size": 2,
    "max_turns_per_episode": 6,
    "max_generations": 3,
    "improvement_margin": 0.05
  }
}
```

## Library API

Autopoiesis is also a native TypeScript library (ESM).

```ts
import {
  runFullSimulation,
  LLMClient,
  ActorAgent,
  Critic,
  Mutator,
  Provisioner,
  FrameworkConfig,
  resolveLanguageModel,
} from "autopoiesis";

const llmClient = new LLMClient(resolveLanguageModel("openai"));

await runFullSimulation({
  config: FrameworkConfig.parse(config),
  initialState,
  agents: {
    buyer: new ActorAgent({ archetypeId: "buyer", immutableCore, mutableStrategy, llmClient }),
    dealer: new ActorAgent({ archetypeId: "dealer", immutableCore, mutableStrategy, llmClient }),
  },
  judge: new Critic(rubric, judgePrompt, llmClient),
  mutator: new Mutator(mutatorPrompt, llmClient),
  provisioner: new Provisioner(provisionerPrompt, llmClient),
  llmClient,
  onGenerationComplete: (generation, results) => console.log(generation, results),
});
```

| Module | Exports |
| :--- | :--- |
| Core | `EnvironmentManager`, `buildTriageContext`, `classifyStateFields`, `pruneMonologues`, `summarizeDeepHistory` |
| Agents | `ActorAgent`, `TensionDisruptor`, `InformationDisruptor`, `Critic`, `Mutator`, `Provisioner`, `Explorer`, `Capitalizer` |
| Schemas | `ActionProposal`, `JudgeEvaluation`, `MutatorProposal`, `NewAgentProvisioning`, `FrameworkConfig`, and more |
| Memory | `SqliteDatabase`, `VectorMemory` |
| LLM | `LLMClient`, `resolveLanguageModel` |
| Errors | `EpisodeCorruptedError`, `PermissionViolationError`, `MaxAgentsExceededError`, `UnsafeAgentDesignError`, `CostLimitExceededError` |

The developer contracts and error-handling fallbacks are specified in [API & Interfaces](./docs/api_and_interfaces.md).

## Project Structure

```text
.
├── docs/            # Specification — the single source of truth
├── scenarios/       # No-code scenario definitions
└── src/
    ├── agents/      # Actor, Disruptor, Critic, Mutator, Provisioner, Explorer, Capitalizer
    ├── cli/         # `poiesis` commands and project templates
    ├── core/        # EnvironmentManager, context management, statistics
    ├── errors/      # Typed framework errors
    ├── llm/         # Provider resolution and LLM client
    ├── memory/      # SQLite and vector memory
    ├── schemas/     # Zod schemas for state, actions, meta-agents, config
    ├── orchestrator.ts
    └── index.ts     # Public API
```

## Documentation Index

This is a highly modular framework. Read the documentation in this order to understand how self-improving and self-creating agents are built.

### 1. Phase 1: Core Theory & Mechanics
*Understanding the "What" and "How" of the system.*
*   [**System Architecture**](./docs/system_architecture.md) — The 8-step Execution Loop and agent taxonomy.
*   [**Agent Design & State**](./docs/agent_design_and_state.md) — The `EnvironmentState` payload and JSON output schemas.
*   [**Self-Creation Mechanics**](./docs/self_creation_mechanics.md) — How systemic deadlocks trigger the dynamic architecting of new agents (The Provisioner).
*   [**The Self-Improvement Loop**](./docs/self_improvement_loop.md) — The Actor-Critic pipeline, shadow trials, and monotonic non-decreasing math.
*   [**Context Management**](./docs/context_management_and_summarization.md) — Mitigating context window pressure via tiered summarization and state pruning.

### 2. Phase 2: System Implementation
*How to build the infrastructure.*
*   [**Configuration Reference**](./docs/configuration_reference.md) — List of all config fields, defaults, and CLI override precedence.
*   [**Data & Memory Schemas**](./docs/data_and_memory_schemas.md) — SQLite logic, schema versioning, indexing, and RomaDB/FAISS vector retrieval.
*   [**Core System Prompts**](./docs/core_system_prompts.md) — The Tripartite Architecture (Immutable/Mutable/Dynamic) and full prompts for all Meta-Agents.
*   [**API & Interfaces**](./docs/api_and_interfaces.md) — The developer contracts and 3-level error-handling fallbacks.
*   [**Engineering Implementation**](./docs/engineering_implementation.md) — TypeScript core library, Zod schemas, and complete method body pseudocode.

### 3. Phase 3: Safety & Evaluation
*How to control and measure the agents.*
*   [**Evaluation & Math**](./docs/evaluation_and_math.md) — The discrete `-5` to `+5` scoring rubric and rigorous A/B testing thresholds.
*   [**Safety & Sandboxing**](./docs/safety_and_sandboxing.md) — Defending against Arbitrary Code Execution, DoS, and prompt injection (includes complete Test Plan).

### 4. Phase 4: Applied Use Cases & Meta-Agents
*Seeing it in action and exploring specialized asynchronous agents.*
*   [**Applicability Matrix**](./docs/applicability_matrix.md) — 11 perfect-fit domains, 8 adaptable domains, and 3 anti-patterns for this framework.
*   [**US-Iran Simulation**](./docs/us_iran_simulation.md) — The geopolitical benchmark case study mapping abstract agents to real-world entities.
*   [**Code Review Adaptation**](./docs/code_review_implementation.md) — Mapping the negotiation framework to Automated Code Reviews (ACR).
*   [**Explorer Agent**](./docs/explorer_agent.md) — The outward-looking "Possibility Researcher" that synthesis convergence hypotheses.
*   [**Capitalizer Agent**](./docs/capitalizer_agent.md) — The Interjector that eavesdrops on internal monologues to calculate hidden overlaps.


## Development

| Script | Purpose |
| :--- | :--- |
| `pnpm build` | Compile TypeScript to `dist/`. |
| `pnpm dev` | Run `src/index.ts` with `tsx`. |
| `pnpm test` | Run the full Vitest suite. |
| `pnpm test:watch` | Run tests in watch mode. |
| `pnpm test:security` | Run the `SEC-` security test plan only. |

## Security

Agent output is untrusted input. The framework enforces:

- JSON deserialization via `JSON.parse()` only; `eval()` is never used.
- Zod validation on every agent response, with graceful turn penalties on failure.
- Permission boundaries (`PermissionViolationError`), agent population caps (`MaxAgentsExceededError`), unsafe design rejection (`UnsafeAgentDesignError`), and cost ceilings (`CostLimitExceededError`).

The threat model and full test plan are in [Safety & Sandboxing](./docs/safety_and_sandboxing.md). To report a vulnerability, contact the maintainers privately rather than opening a public issue.

## Contributing

Contributions are welcome. The `docs/` directory is the specification: code must conform to it, and behavior changes start with a documentation update.

1. Fork the repository and create a feature branch.
2. Read the relevant documents in the [Documentation Index](#documentation-index).
3. Keep all inputs, outputs, and state mutations aligned with the documented Zod schemas.
4. Use `pnpm` exclusively; avoid adding infrastructure dependencies (Redis, Kafka, Docker) for state management.
5. Add tests and ensure `pnpm build` and `pnpm test` pass.
6. Open a pull request describing the change and the documentation section it implements.

## License

Distributed under the ISC License. See [`package.json`](./package.json).
