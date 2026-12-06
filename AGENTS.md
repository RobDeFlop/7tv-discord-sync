# Working on 7TV Discord Sync

This file is the authority for repository-wide contributor and agent rules. Instructions below are mandatory unless marked **prefer**. Tool-specific instruction files link here; add a directory guide only for a verified local exception, and link it from here.

## Before changing anything

Read the relevant issue for acceptance criteria and progress, and the nearest implementation, callers and tests. Verify the behavior against code rather than treating an issue note or example as a spec. Use the single [glossary](GLOSSARY.md) in code, tests, issues and docs. Read relevant decisions under `docs/adr/` if present; surface conflicts before changing an accepted decision.

Fix the cause with the smallest change that satisfies the requirement. Reuse existing commands, policies and infrastructure, and follow the [design principles](#design-principles). Do not add speculative extension points, dependencies, unrelated cleanup or workarounds. Remove code, imports and comments made obsolete by the change. A stub, hardcoded success or unimplemented path is outstanding work, not a completed feature.

## Architecture and domain invariants

| Owner | Responsibility and boundary |
| --- | --- |
| `src/bot/` | Discord interactions, authorization, reply visibility, events and feedback delivery. Use `SlashCommand` subclasses and the registry; send business operations to the core. Wire production dependencies in `src/bot/application.ts`. |
| `src/core/` | Reconcile Server state and execute commands using domain objects and injected ports. Each `Command` subclass implements `execute`; do not introduce a command-kind switch. |
| `src/domain/` | Own identity, quotas, slot precedence, Server state, snapshots and domain feedback. Keep I/O and SDK types out. |
| `src/ports/` | Define abstract classes in project vocabulary. Production adapters and in-memory fakes extend the same contracts. Keep SDK responses and database rows behind the ports. |
| `src/adapters/`, `src/image/` | Translate Discord, 7TV, PostgreSQL and image formats at the edge. Map external data to domain types here, not in reconciliation or slash replies. |

- Dependencies point inward: core may use ports and domain; neither imports the bot, concrete adapters or test fakes. Avoid circular imports, including through barrel exports. Compose collaborators by constructor injection; use inheritance for the established port, slot occupant, command, slash-command and error families.
- Sync is one-way, 7TV → Discord. Scope reads and writes per Server. Only modify Managed Emotes; never rename, delete or displace a Reserved Slot. Apply domain Precedence within each static or animated quota, not across quotas.
- Route overlapping commands and automatic syncs through the shared `ServerLock`; keep unrelated Servers independent. Preserve the Discord write queue's ordering and rate-limit handling. Await network, storage and image operations; bound fan-out and give detached work an explicit error handler. Never block the event loop waiting for I/O or a retry.

## Design principles

- **Deep modules.** A class, type, file or parameter earns its place by hiding behavior behind a small interface. Before adding one, apply the deletion test: if removing it would spread the same rule across several callers, keep it; if it would only move code, write the code directly where it is used. Extract shared behavior once callers need the same rule.
- **Seams where something varies.** Add an abstract class or port when callers need interchangeable implementations or when deterministic tests need a substitute that existing test tools cannot provide. For a closed set of known variants, use a tagged union inside the owning module.
- **Tagged unions for outcomes and states.** Give each variant a `kind` and the data it needs. Switch on `kind` exhaustively, with a `default` that assigns the value to `never`, so a new variant fails to compile until every switch handles it.
- **Existing files first.** Add behavior to the file that owns the concept. Create a file for a new logical component, and keep a component's types beside its behavior.
- **Named limits.** Declare each threshold or external limit once, as a static constant on the type that owns the rule (or an `export const` in a stateless module), with a doc comment giving the reason. Every caller reads that constant.
- **Small signatures.** Order parameters as primary data, collaborators, options, then callbacks. More than four parameters signals a missing value type or a shallow interface.
- **Full names.** Write whole words for names (`message`, `server`, `emote`); a single letter fits only a short callback parameter.

## TypeScript and contracts

- Preserve strict compilation, checked indexed access and explicit overrides. Use `import type` for type-only dependencies. Accept untrusted input as `unknown` and narrow it at the boundary. Do not substitute `any`, a non-null assertion, a double cast or a compiler suppression for validation. If a library forces an assertion, isolate it at the adapter, explain the invariant and test it.
- Import the owning SDK, port or domain type rather than cloning it. Derive shared shapes from the canonical schema or use generated contracts when available; do not invent a parallel API generator for this bot. For a Drizzle schema change, run `bun run db:generate`, inspect the SQL and include the migration and metadata together. Test migration and snapshot round-tripping against PostgreSQL.
- Put behavior on classes; use a private or static method for an owning class's helper, not a factory returning a bag of functions. A helper with no owning class lives in a module as named exports with descriptive names (`embedCard`, not `card`); never wrap stateless functions in a static-only class (`noStaticOnlyClass`). Declare member visibility; default fields to `private readonly`. Return read-only collections or copies. Mutate `ServerState` through methods and persist via `toSnapshot()` / `fromSnapshot()`.
- Name declarations in camelCase or PascalCase. Object and type properties may also use `snake_case` or `CONSTANT_CASE`, because those keys mirror 7TV, Discord and environment contracts.
- When code needs a union's values at runtime, declare the list once with `as const` beside the type and derive the union: `type Period = (typeof PERIODS)[number]`. To only check a value's shape, use a type annotation instead of `as const satisfies`.
- Keep IDs, names and simple unions as aliases. Use interfaces or types for behavior-free records. Use an immutable class for a domain value whose behavior several callers share; a value read in one place stays a plain record. Use implicit enum values unless storage or a wire contract requires explicit values.
- In conditions, use booleans directly or negate them with `!` rather than comparing them to `true` or `false`. Check for `null` explicitly when it represents a distinct unknown state.

## Comments and writing

A comment states why: the reason, constraint or consequence the code cannot show. Keep it to one sentence where possible, and write it as permanent documentation of the code as it is, without referring to the change that produced it.

No declaration needs a comment by default. Before writing or keeping one, delete it in your head: if the name, signature and types still tell the reader the same thing, leave it out. A doc comment earns its place with a reason, unit, `null` or throw behavior, ordering rule or named limit. No section dividers.

```ts
// Good: the reason
// Discord counts animated and static emojis against separate quotas.
const inQuota = synced.emojisIn(quota);

// Bad: restates the code
// Get the emojis in the quota
const inQuota = synced.emojisIn(quota);
```

For error handling, name the recovery: `// Best-effort: the next reconcile retries from saved Server state.` beats `// Log and continue`.

Docs, issues, PRs, comments and admin feedback use short sentences in active voice, address the reader as "you", and back claims with a number or an example. Choose plain words (use, complete, important) and punctuate asides with commas or periods.

## Failures and diagnostics

Translate expected service failures into typed errors at the boundary. Use `DomainError.toFeedback()` for actionable admin feedback; keep SDK exceptions out of user replies. Narrow caught values, preserve the cause when wrapping an exception, and retain enough context to identify the failed operation. Recover only when the caller can distinguish the degraded outcome from success. Never silently catch an error.

Use `logger.write` (the shared `Logger` instance from `src/logger.ts`) with the appropriate `LogLevel` for bot diagnostics. Its message argument is a string: give events stable names and include safe named fields, e.g. `sync_failed server=<id> operation=reconcile`. Keep raw request bodies, authorization headers, Discord tokens and database URLs out of logs, feedback, test output and status notes.

## Verification and handoff

1. Test features and fixes through observable behavior. Put `bun:test` cases beside the implementation. Drive core behavior through its public API with the port fakes in `src/testing/`. For a fix, add a case that fails without it; cover the affected success, boundary and failure paths (e.g. quota exhaustion, permission loss or partial Discord writes).
2. For code changes run `bun run typecheck` and the affected tests, e.g. `bun test ./src/core/slots.test.ts`. Before declaring the suite green, run `bun test --timeout 30000` with `TEST_DATABASE_URL` set to a **disposable test database**. The store suite migrates and deletes test state; it ignores `DATABASE_URL` and skips when `TEST_DATABASE_URL` is unset. Never use an operator database. To start a disposable PostgreSQL instance and run the full suite locally, follow [Store tests](README.md#store-tests).
3. Run `bun run lint` and `bun run format:check` (Biome). Fix findings instead of suppressing them, including `noStaticOnlyClass`; a `biome-ignore` needs a reason. Run `git diff --check` for whitespace. For docs-only edits, verify paths, links, commands and behavior claims against their owners; runtime tests are not required unless the edit changes an executable example that needs them.
4. For packaging or deployment changes, use the matching checks in `.github/workflows/test-image.yml`, `scripts/test-compose.sh` or `scripts/test-install-bundle.sh`; verify the operator-facing artifact, not just the source. Never weaken a check, skip a failure or regenerate expected output merely to pass. When the same command fails twice, find the cause before running it again. Report commands actually run, failures, skips, and what remains unverified.
5. Document public contracts (inputs, outcomes and failure semantics) and explain *why* non-obvious policy or ordering exists. Update operator docs and examples with behavior changes; record significant architectural decisions under `docs/adr/` when settled. Record progress, blockers and next actions on the relevant issue, not in a repository file.

## Issues and triage

Use GitHub Issues via `gh` for specs, requests and tracking. Read the issue body and comments (`gh issue view <n> --comments`); search before filing. PRs are not a feature-request triage surface. In mixed references, distinguish a PR from an issue before updating it.

| Triage label | Apply when |
| --- | --- |
| `needs-triage` | A maintainer must evaluate the issue. |
| `needs-info` | Work awaits information from the reporter. |
| `ready-for-agent` | Requirements are sufficient for unattended implementation. |
| `ready-for-human` | Implementation requires a human. |
| `wontfix` | The project will not act on it. |

For wayfinding, keep one `wayfinder:map` issue with notes, decisions and open questions. Track tickets as native sub-issues labelled `wayfinder:<type>` (`research`, `prototype`, `grilling`, `task`) and blockers as native issue dependencies. Where unavailable, list children in the map with `Part of #<parent>` in each child and `Blocked by: #<n>` in blocked tickets. Claim the first open, unassigned child in map order with no open blockers by assigning the driving developer. On resolution, comment the answer, close the ticket and link the decision in the map.
