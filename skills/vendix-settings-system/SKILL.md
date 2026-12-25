---
name: vendix-settings-system
description: >
  Store and organization settings: persistence, defaults, templates, branding, frontend integration. Trigger: settings sections, store_settings/organization_settings, default_templates, debugging settings defaults/sync.
license: Apache-2.0
metadata:
  author: rzyfront
  version: "1.2"
  scope: [root]
  auto_invoke:
    - "Adding new settings sections to stores or organizations"
    - "Modifying store_settings or organization_settings"
    - "Working with default_templates"
    - "Understanding settings inheritance and defaults"
---

# Vendix Settings System

## Purpose

Use this skill for `store_settings`, `organization_settings`, hardcoded defaults, manual templates, branding persistence, and settings UI integration. Use `vendix-panel-ui` for sidebar/module visibility details.

## Current Sources Of Truth

| Concern | Source |
| --- | --- |
| Store settings defaults | `apps/backend/src/domains/store/settings/defaults/default-store-settings.ts` |
| Store settings type | `apps/backend/src/domains/store/settings/interfaces/store-settings.interface.ts` |
| Store settings API | `apps/backend/src/domains/store/settings/settings.service.ts` and controller |
| Organization settings defaults | `apps/backend/src/domains/organization/settings/defaults/default-organization-settings.ts` |
| Organization settings API | `apps/backend/src/domains/organization/settings/settings.service.ts` and controller |
| Manual templates | `default_templates` seeded by `apps/backend/prisma/seeds/default-templates.seed.ts` |
| Store settings frontend | `apps/frontend/src/app/private/modules/store/settings/general/*` |

## Core Rules

- `store_settings.settings.branding` is the source of truth for store branding.
- Legacy `app` settings are generated or mapped for frontend compatibility; do not make `app` the new source of truth.
- Store operational fields still sync with `stores`: `name`, `logo_url`, `store_type`, and `timezone`.
- Store settings updates sanitize logo/favicon URLs; never persist signed S3 URLs.
- `getDefaultStoreSettings()` is the primary store default path.
- `default_templates.store_default_settings` is manual/template-based and may lag hardcoded defaults; do not treat it as the only source of defaults.
- `store_settings` is a scoped singleton row; use `vendix-prisma-scopes` before changing Prisma access patterns for it.
- Organization settings are simpler full-JSON settings through GET/PUT; do not document branding-only endpoints unless they exist.
- Personal vs business (QUI-1394): what only affects the signed-in person (`user_settings`: theme, size, own notices, own menu) lives in «Mi perfil» (`apps/frontend/src/app/shared/components/my-profile/README.md`, `/admin/mi-perfil/<section>`); what changes the store, the organization or other people lives in Configuración. Never mix them or link from «Mi perfil» to Configuración.
- Frontend store settings currently use signals and explicit save through `saveSettingsNow()`, not BehaviorSubject autosave.

## Adding A Store Settings Section

1. Add or update the interface in `store-settings.interface.ts`.
2. Add hardcoded defaults in `default-store-settings.ts`.
3. Add DTO validation in `settings-schemas.dto.ts` and `update-settings.dto.ts`.
4. Update `settings.service.ts` merge/sync logic only if the section affects other tables.
5. Update frontend interfaces/components if the section is user-editable.
6. Update `default_templates` only if manual template application should include the section.

## Store Settings Persistence

- When using `StorePrismaService`, avoid `findUnique` for `store_settings` reads because scoped filters can turn the unique lookup into an invalid `WhereUniqueInput` with `AND`.
- Prefer a local helper such as `findStoreSettings(store_id)` that uses `findFirst({ where: { store_id } })`.
- For updates that must stay tenant-guarded, prefer `updateMany({ where: { store_id }, data })` or another scope-safe write shape. Use `upsert` only when the scoped service preserves the unique field at the top level.
- Merge partial settings with `mergeStoreSettingsWithDefaults()` before reading nested sections so missing JSON keys do not force setup-mode defaults over existing production data.

## Branding And S3 URLs

- Store S3 keys, not signed URLs.
- On update, extract keys before persisting logo/favicon values.
- On read/public exposure, sign keys with S3 service when a public URL is needed.
- Use `vendix-s3-storage` before editing upload or URL persistence behavior.

## Frontend Integration

The current store settings UI uses Angular signals for local state and explicit save actions. Do not reintroduce legacy `BehaviorSubject` autosave examples without checking the current component/service.

Key files:

- `apps/frontend/src/app/private/modules/store/settings/general/services/store-settings.service.ts`
- `apps/frontend/src/app/private/modules/store/settings/general/general-settings.component.ts`

## AI Agent Settings

- The store holds only the two switches (`vexi.enabled`, `vex.enabled`; owner/admin only), usage bars and history under `/admin/settings/ai-agents`. Agentic config (model, provider, voice, prompt, iterations) lives only in superadmin's agent sheet (`superadmin/ai-engine/agent-runtime/:agentKey`, `AgentRuntimeConfigService`) and is identical for every store; the plan decides what a store gets (`plan_ai_entitlements`).
- `vexi.voice_engine` is deprecated: `settings.service.ts` accepts it (an old tab may still send it) and discards it before the merge, so it is never persisted and a PATCH carrying only it writes nothing. Voice is per-reply TTS through the API; realtime voice is retired.
- "Why is it off" comes from `GET /store/ai-agents/status` (same text for store and superadmin); do not rebuild that decision in the browser.

## Ownership Boundaries

| Need | Use |
| --- | --- |
| Sidebar/module visibility | `vendix-panel-ui` |
| Theme tokens and CSS variables | `vendix-frontend-theme` |
| S3 logo/favicon handling | `vendix-s3-storage` |
| Prisma schema changes | `vendix-prisma` and `vendix-prisma-migrations` |
| Mobile-native settings UI | `mobile-dev` (only when the task names mobile) |

## Related Skills

- `vendix-panel-ui` - `panel_ui` menu visibility
- `vendix-s3-storage` - Logo/favicon URL handling
- `vendix-zoneless-signals` - Frontend signals patterns
- `vendix-prisma` - Settings schema changes
