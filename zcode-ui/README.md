# Exekielx ZCode UI

This directory vendors the front-end portions of [ZCode](https://github.com/zai-org/ZCode) for Exekielx.

- Upstream commit: `82a618d43999f50b22115cfba5d602ec2c6b9e8b`
- Upstream license: Apache-2.0
- Vendored packages: the workspace dependencies of `@zcode/web` and `@zcode/ui`
- Excluded: desktop shell, CLI, ZCode server, documentation app, and unrelated applications

Local modifications will be recorded in this file. The original `LICENSE`, `NOTICE.md`, and `THIRD-PARTY-NOTICES.md` are preserved alongside this document.

## Initial modifications

- Added a standalone workspace root limited to the front-end dependency graph.
- Removed the upstream `prepare` lifecycle script for this isolated package.
- Added direct `dev:web` and `build:web` scripts that do not start the ZCode server.
- Relaxed the local Node engine floor to match the Exekielx toolchain.
- Removed four desktop/test-only pnpm patches that are outside the front-end dependency graph.
- Limited optional native binaries to the current host architecture for local front-end development.
- Added a development-only `?preview=1` entry that renders the upstream `Root` with Exekielx services.
- Added `packages/web/src/exekielx/`:
  - `api.ts` — local Node gateway HTTP/SSE client.
  - `conversation.ts` — ZCode conversation/sessions-index transports backed by pi events.
  - `services.ts` — the minimum ZCode service surface backed by pi sessions.
- Added two narrow custom-transport hooks in `packages/ui/src/v4/agentConversationTransport.ts` and `agentSessionsIndexTransport.ts` so the vendored UI can use Exekielx transports without a ZCode Agent server.
- Added `/exekielx-api` to the Vite dev proxy (target `127.0.0.1:30144`).
- Adjusted the composer's provider catalog check so local pi models remain selectable in existing sessions, not only draft sessions.
- Implemented selection-aware `modelSelectionService.getView(input)`: the reasoning slider now persists draft thought changes instead of being overwritten by the preferred default selection.
