# Coding standards

These rules cover the judgement calls that tooling cannot check. [AGENTS.md](AGENTS.md) owns architecture, contracts and verification.

## Design principles

- **Deep modules.** A class, type, file or parameter earns its place by hiding behavior behind a small interface. Before adding one, apply the deletion test: if removing it would spread the same rule across several callers, keep it; if it would only move code, write the code directly where it is used. Extract shared behavior once callers need the same rule.
- **Seams where something varies.** Add an abstract class or port when callers need interchangeable implementations or when deterministic tests need a substitute that existing test tools cannot provide. For a closed set of known variants, use a tagged union inside the owning module.
- **Tagged unions for outcomes and states.** Give each variant a `kind` and the data it needs. Switch on `kind` exhaustively, with a `default` that assigns the value to `never`, so a new variant fails to compile until every switch handles it.
- **Existing files first.** Add behavior to the file that owns the concept. Create a file for a new logical component, and keep a component's types beside its behavior.
- **Named limits.** Declare each threshold or external limit once, as a static constant on the type that owns the rule (or an `export const` in a stateless module), with a doc comment giving the reason. Every caller reads that constant.
- **Small signatures.** Order parameters as primary data, collaborators, options, then callbacks. More than four parameters signals a missing value type or a shallow interface.
- **Full names.** Write whole words for names (`message`, `server`, `emote`); a single letter fits only a short callback parameter.

## Comments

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
