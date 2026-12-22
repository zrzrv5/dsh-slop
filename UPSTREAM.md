# Upstream baseline

## Current pin

- Repository: `https://github.com/deepseek-ai/deepseek-harness.git`
- Release: `dsh-v0.3.0-rc.4`
- Commit: `22a53e17f6b4c38096bfa655da76c46f2f9887b3`
- Verified: 2026-12-22

The tag commit was read from GitHub and the published npm packages were installed from the lockfile. The only change over rc.3 lets the Bash tool run a command without a `description`; SLOP needed no source change.

Earlier pin: `dsh-v0.3.0-rc.3` (`181d6850adc0aee018af2e4d66def7f42f23e3be`, verified 2026-12-16). Session format is V4 in both, so no migration is needed.

Earlier pin: `dsh-v0.2.2-rc.5` (`9c2670d3bce5275e0d1610272958121af87787bb`, verified 2026-11-20).

The tag was verified against GitHub and the published npm packages. Compared with `0.2.2-rc.1`, upstream adds multi-level subagents, updates its worktree review UI, and changes the default search routing. Queue passes worker inputs directly to the managed activation call and aligns Zod with the upstream projection schema dependency (4.6.6).

## Changes adopted

- 0.3.0-rc.3 moves to Cordis 4.2.1, Schemastery 3.20.1, Loader/Include/Group 1.2.1, Timer 1.3.1 and React 19.3, and raises the Node.js floor to `^24.22.3 || >=26.13.1`. Packages removed upstream left the release-age allowlist.
- Tool executors became root registries (`dsh-tool-registry-native`, `dsh-tool-registry-ptc`); `ctx.tools.schemas()` and `definitions()` are gone in favor of `ctx.tools.getAll()`. Under a PTC root `ctx.tools.get()` sees only `run_code`, so the Goal policy now denies `create_goal` for every Agent instead of only Agents whose root lists it; the scoped deny also filters PTC bindings.
- A scope's restriction exempts that scope's own registrations. Computer use, on by default, registers `cua_run_code` in each Agent's own scope, so Queue worker presets add `dsh-tool-registry-native` with `allow` (their observation tool plus `structured_output`). The registry is now a runtime dependency of the plugin.
- `SystemPrompt` injects `sessionProjections`, which injects the new `sessionData` service; tests load a session-data implementation first. `ctx.sessions.create()` is gone; tests use the testkit's `createLiveSession()`. `SessionStore` moved to `dsh-session-store`.
- Prompt sections require `order`; the SLOP block takes the order just before the persona suffix so assembly keeps it in place.
- Client UI packages are dynamic plugins whose package root is a Host stub. SLOP imports `/client` entries, which the client build treats as shared externals.
- `ProfileContext.overlays` became `overlayPaths`.
- The webserver authenticates upgrade routes by default (`auth: required`). SLOP keeps that default in front of its nonce and origin admission.

- 0.2.2-rc.1 (2,623 commits over rc.5) moves to Cordis 4.1.0, Loader/Include 1.1.0 and Schemastery 3.19.0, and requires Node.js 24.9 or later. Session format is unchanged.
- Session projection registration resolves to a handle. Queue awaits its receipt projection in `apply()` and reads it through that handle; Chat presets are read through `agentPresets.presetForSession()` instead of the deprecated registry `stateOf()`. The Agent's scope does not inject the preset registry, so Queue reads it with `ctx.get('agentPresets')`.
- Tool execution moved into executor plugins (`dsh-tool-executor-native`, `dsh-tool-executor-ptc`), and tool declarations come from step admission instead of `system-prompt/assemble`. SLOP only edits prompt sections in that waterfall, and the Goal policy's scoped restriction and execution guard still apply to native calls and the generated PTC SDK. Client code imports PTC dispatch event types from `dsh-tool-executor-ptc/client`.
- Upstream merged Worktrees into **Change requests & worktrees** and warns that also inserting `worktree`/`tool-worktree` rows makes duplicate, read-only controls. The standalone profile no longer inserts them; users enable that switch on the Plugins page. The launcher smoke still mounts the worktree service to check that Knowledge and Queue keep the original project.
- The composer gains a `sending` phase while the Host accepts a message. SLOP's Setup and Machine-connect actions already treat any phase other than `plain` as busy.
- Version-scoped `packageExtensions` follow upstream's development versions (katex 0.18.7, shiki 4.4.3, zustand 4.5.7) and add the primitives' new undeclared imports `@deepseek-ai/dsh-util-code-language` and `micromark-util-decode-string`.
- DSH's PTC SSH protocol 3 does not affect Machine, which uses its own OpenSSH/ssh2 transport and `--stdio-json-v1` helper.
- Replace `webRuntime` with public `webStartup.trustedHosts`; consume named JSONL persistence exports.
- Queue fallback uses managed `startActivation` with caller delivery and dedicated restricted presets. Queue owns cancellation after publication and releases the exact activation. The child's own `structured_output` registration stays outside the preset's tool restriction.
- Standalone composition adds upstream Plugin Market and leaves directory-picker selection to upstream's automatic provider.
- Optional persistent PTC memory is supplied as an explicit patch; per-call execution remains the default.
- Plugin archives name components by paths anchored beside the bundle patch. Bare names install live on Linux, but on Windows they resolve to native real paths that can miss the profile layer, so the components' own `@deepseek-ai/cordis` imports fail. The archive declares exact `engines.dsh` compatibility.

## Dependency policy

DSH-SLOP stays out of tree. It consumes the exact matching set of public `@deepseek-ai/dsh-*` packages and contributes an installable bundle, a standalone profile, agent presets, Skills and client modules. It must not edit upstream packages, vendor selected upstream source files, or depend on undocumented source paths.

Because DSH is a developer preview with explicit compatibility-breaking changes, all DSH packages use one exact version. No caret, tilde, `next`, `master` or floating Git reference is allowed in a release lockfile. Version-scoped `packageExtensions` in `pnpm-workspace.yaml` supply imports that a published upstream package forgot to declare; they do not edit upstream code.

## Upgrade procedure

1. Immediately before implementation begins and before every release, fetch upstream tags and packages and identify the intended exact tag and commit. If a newer release exists, do not keep calling this pin "latest": either run this upgrade review first or record explicit approval to stay on the older target.
2. Read upstream architecture, migration notes, package manifests, client slot contracts, preset examples and persistence format changes.
3. Update the compatibility fixture (`tests/fixtures/upstream-release.json`) and all DSH package pins together on a dedicated branch.
4. Build from a clean checkout and run composition, preset-mount, client-module, migration, restart-recovery and end-to-end acceptance tests.
5. Record behavior changes and the new exact commit here.
6. Merge only when the complete product passes. Do not carry compatibility shims for an unshipped upstream format unless real user data requires a migration.

Community packages may be studied or adopted only after review of source, license, release pin, threat model, maintenance and compatibility. See [runtime](docs/internals/runtime.md) for the boundary between SLOP and external runtime configuration.

## Validation

See [status](docs/status.md) for candidate checks and outstanding real-system evidence. Repository checks do not validate an operator's deployment, accounts or historical data.

## Native Windows SSH dependency

Machine pins the MIT-licensed [`ssh2` 1.17.0](https://github.com/mscdex/ssh2/releases/tag/v1.17.0), tag commit `844f1edfc41589737671f96a4f4e76afdf46abd4`, with development-only `@types/ssh2` 1.15.6. The published client, agent, host-verification, exec and SFTP APIs were reviewed against that installed release. This is a Machine transport dependency; it adds no personal provider or credentials to core.

The archive bundles its installed JavaScript runtime and required dependency graph with original licenses, removing generated-package lifecycle scripts, dependency test/example fixtures, TypeScript build caches and optional native addons. This avoids Harness's strict build-script approval gate and keeps Windows installation independent of compilers and WSL. The SSH library handles protocol cryptography; SLOP owns explicit host-key approval, owner-scoped protected prompts, profile-revision checks and connection lifetime. Algorithm negotiation intersects the resolved OpenSSH policy with supported modern algorithms. Unsupported proxy, certificate and hardware-key configuration fails explicitly instead of silently connecting directly.

A repository-wide dependency audit is not clean: existing transitive dependencies have advisories. The SSH runtime graph had none in that audit, which is not a claim that the library or Host is vulnerability-free.
