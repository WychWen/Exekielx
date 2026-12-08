# ZCode UI Port

## Decision

Exekielx reuses ZCode's Apache-2.0 front-end source. A small local Node gateway embeds the pi SDK directly and replaces ZCode's server. There is no Python layer and no ZCode agent runtime in the port.

## Source

- Repository: `https://github.com/zai-org/ZCode`
- Commit: `82a618d43999f50b22115cfba5d602ec2c6b9e8b`
- License: Apache-2.0
- Vendored workspace: `zcode-ui/`
- Original license, NOTICE, and third-party notices are preserved.

## Current Milestone

- Vendored the 13 workspace packages required by `@zcode/web` and `@zcode/ui`.
- Installed dependencies and built the upstream web application successfully.
- Added `gateway/server.mjs`, which embeds `@earendil-works/pi-coding-agent` and reuses pi's JSONL session storage.
- Added `?preview=1` entry that renders ZCode's real `Root` with Exekielx services.
- Added a ZCode-to-Exekielx transport adapter for conversation and sessions-index topics.
- Verified real session creation, prompt streaming, assistant rendering, model selection, and todo/plan projection end to end.

## Next Milestones

1. Hide or remove authentication, billing, plugin-store, remote-control, desktop, onboarding, and Z.ai-specific UI.
2. Add extension permission/ask-user dialogs to the active conversation timeline.
3. Add file/diff cards and richer tool renderers for the Exekielx tool set.
4. Add regression coverage for the retained UI surfaces and the gateway API contract.
