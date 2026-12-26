---
name: vendix-panel-ui
description: >
  Panel UI module visibility: industry rules (INDUSTRY_HIDDEN_MODULES), store/user panel_ui, MenuFilterService, sidebar filtering, menu order (panel_order), what each person hides (panel_hidden). Trigger: adding sidebar modules, panel_ui config, ordering the menu, debugging why a module is hidden (visibility vs permissions).
license: Apache-2.0
metadata:
  author: rzyfront
  version: "1.9"
  scope: [root]
  auto_invoke:
    - "Adding modules or submodules to the sidebar"
    - "Configuring panel_ui visibility"
    - "Working with MenuFilterService or menu filtering"
    - "Adding new menu items to admin layouts"
    - "Editing industry rules in INDUSTRY_HIDDEN_MODULES"
    - "Adding or editing per-industry module rules"
    - "Explaining why a module is not visible to a user"
    - "Adding a menu entry to the store module catalog"
---

# Vendix Panel UI

`panel_ui` is UI visibility only, never authorization. Protect APIs with `PermissionsGuard` / `@Permissions` / subscription guards (`vendix-permissions`, `vendix-subscription-gate`).

Detail (read on demand): `references/backend-flow.md` (template merge, lazy soft merge, "Nuevo" badge, super_admin backfill, industry DTO plumbing) and `references/frontend-surfaces.md` (key files, `diagnose()`, module catalog, `app-panel-ui-modules-editor` contract and consumers).

## Mandatory plan decisions (new module/submodule key)

The plan must state, with a 1–2 line justification each; otherwise block and ask. PRs adding a key to `PANEL_UI_FALLBACK` without them are rejected.

1. `default_visible_for_privileged_users` (`true`/`false`) = the fallback value. `true` for features useful to all; `false` for experimental / super_admin-only.
2. `show_new_badge` (`yes`/`no`, default `yes`): surfaces in the user dropdown banner and on the cards of «Mi panel». The sidebar never renders "Nuevo".

Sub-cards inside an existing page (e.g. "Módulos de la Tienda" in `settings_general`) add no key → N/A.

## Filter chain (`MenuFilterService`, AND; a later step never widens)

1. Industry — `getModulesHiddenByIndustries(industries)`: hidden only if hidden for **every** store industry (set-intersection). Industries fallback: `storeSettings.general.industries` → `authFacade.userIndustries()` → `['retail']`.
2. Store panel UI — `storeSettings.panel_ui.STORE_ADMIN[key] === false` (strict; absent = allowed, never `!value`).
3. User panel UI — `user_settings.config.panel_ui[app_type][key] === true`.
4. `store_type` (`STORE_TYPE_HIDDEN_MODULES`).
5. `module_flows` (accounting / payroll / invoicing).
6. Operating / fiscal scope (`vendix-operating-scope`, `vendix-fiscal-scope`).
7. Subscription gates (`vendix-subscription-gate`).

8. What the person hid (`panel_hidden`), last and after sorting. See below.

Owner bypass: `authFacade.isOwner()` skips step 3 (owner sees every module regardless of own `panel_ui`), mirrored in `panelUiGuard` and `firstActiveModuleRoute`.

Direct URL: `panelUiGuard` (`core/guards/panel-ui.guard.ts`, in `store_admin.routes.ts` `canActivate`/`canActivateChild` after `AuthGuard`) maps URL → keys with `resolveKeysForRoute()` and redirects hidden modules (user panel UI or industry) to `firstActiveModuleRoute()` with a toast. `PANEL_UI_TERMINAL_ROUTE` (`/admin/settings/general`, owner) and `PANEL_UI_NO_ACCESS_ROUTE` (`/admin/no-access`) always pass to avoid loops. Still UX, not authorization.

Any new hiding rule goes inside `diagnose()` (first blocker wins; backs Vexi `ui_why_hidden`), never as a separate `if` in a consumer. Authorization prefilters go in `passesAuthorizationGates()` and their inputs in `authorizationGates$`.

## Hide vs. lock (UI pattern, mandatory)

A module the store cannot use is either **hidden** or shown with a **lock**. The cause decides, never the component:

| Cause | Sidebar / Apps card | Direct URL |
| --- | --- | --- |
| Plan does not include it (`isPlanLocked`) | Visible **with lock** (`_planLocked`); click opens the upgrade paywall | Plan paywall |
| Industry does not allow it (incl. always-enforced `flows`, `documents`) | **Hidden** | Blocked (`isIndustryLocked` → industry paywall) |
| Operating / fiscal scope mismatch | **Hidden** (`resolveScopeOutcome` never returns `lock`) | Blocked |
| Panel UI off, permissions, `store_type`, `module_flows` | **Hidden** | Blocked |

The lock means "an upgrade unlocks this"; only the plan can promise that. A lock for something the user can never unlock (industry, scope) confuses and clutters the UI, so it is a bug. `isLockedForSidebar` paints only the plan lock; do not add another lock source.

## Core rules

- Canonical shape is nested by `app_type` (`ORG_ADMIN`, `STORE_ADMIN`, `STORE_ECOMMERCE`, `VENDIX_LANDING`). Flat legacy shape is discarded on read; never write it.
- Defaults: `DefaultPanelUIService` = DB template deep-merged with `PANEL_UI_FALLBACK` (5-min cache). Adding a key to the fallback is enough; no seed/migration/backfill for privileged users.
- Privileged roles (`PRIVILEGED_ROLE_NAMES` in `privileged-roles.util.ts`: owner, admin, super_admin) get defaults filled into `undefined` keys at read time; `false` is always respected. Other roles get `panel_ui` as stored; admin curates them or super_admin uses `POST /superadmin/users/sync-panel-ui`. Any role list must import `PRIVILEGED_ROLE_NAMES`.
- Menu filtering is label-driven via `moduleKeyMap` (array = OR). Labels collide: register new entries by key in `store-module-catalog.constant.ts`; `resolveStoreModule()` returns `null` on ambiguity by design.
- An unmapped leaf with no children is silently dropped. No entry skips `panel_ui` (QUI-1213): an entry whose key the editor may not carry uses `panelUiOptOut: true` + its real `panelUiKey` (visible unless the user, or the store/org ceiling, says `false`; the URL guards apply the same rule through `closedByOptOutPanel`). The only always-visible exception is `ownerAlwaysVisible` (owner keeps Configuración → General and Usuarios). A screen that is only configured is not a module: it lives in Configuración without a key; `permissionOnly: true` + its route in `ADMINISTRATION_PERMISSION_ROUTES` opens it by permission alone, even with its group switched off, and shows nothing else of the group (Impresoras / Vendix Print). `leavesWithGroup: true` marks an entry that borrows another module's key («Asistente fiscal» ← `settings`): it leaves the menu when everything else in its group is switched off; its link still opens. Role gates still go in `passesAuthorizationGates()`.
- What is on is edited only with `app-panel-ui-modules-editor`; consumers own persistence. Both it and «Mi panel» draw `app-panel-cards`: never a second list of modules.
- Switching a module switches its submodules; keys gated by industry or store are neither changed nor emitted. Turning it on again turns all of them on.
- **Two screens that do not know each other:** «Módulos de la tienda» (Configuración, base for the whole team, `store:settings:update`) and «Mi panel» (Mi perfil, each person, their own menu). No tab, link or text joins them.

## Menu order (`panel_order`, QUI-1392)

Order is separate from on/off: `panel_ui` never carries it and `panel_order` never shows or hides anything. Resolved list by list: **person → store → recommended**. Nothing is saved until someone sorts.

| Layer | Stored in | Written by |
| --- | --- | --- |
| Person | `user_settings.config.panel_order.STORE_ADMIN` | `PUT /auth/panel-order`: whoever is signed in, only their own |
| Store | `store_settings.settings.panel_order.STORE_ADMIN` | `PUT /store/settings/panel-order`, `store:settings:update` |
| Recommended | `RECOMMENDED_PANEL_ORDER` (`panel-order.ts`, two byte-identical copies) | Code |

- Shape `{ modules: string[], submodules: { [module]: string[] } }`. Empty lists = back to the next layer. The generic settings writes (`PUT /auth/settings`, `PATCH /store/settings`, `PATCH /store/stores/:id`, `PATCH /organization/stores/:id`, their `/settings` and `PATCH /superadmin/stores/:id`) keep the stored order and ignore the one they receive.
- An open session gets the store order when its token renews (`POST /auth/refresh` returns `panel_order`, only in STORE_ADMIN), so staff without `store:settings:read` follow it within about an hour, or at once when they sign in again. A reload alone does not read it.
- **A screen always sends every module**, also the ones that person does not see. The server accepts a partial list, but each missing module goes next to its recommended neighbor: `["products","orders"]` alone leaves Órdenes after Configuración.
- Keys are the `orderKey` of the menu entry: unique in its group, **not** a `panel_ui` key (several entries can share one `panel_ui` key).
- `MenuFilterService` sorts **after** filtering (`orderMenuItems`). Unknown keys are ignored; an entry missing from a saved order goes next to its recommended neighbor.
- **Never move entries of the `STORE_ADMIN_MENU_ITEMS` literal to change the order**: `findItemByModuleKey` takes the first entry with the key, so moving a group changes what the URL guard and Vexi answer. Change `RECOMMENDED_PANEL_ORDER`.
- Screens that sort use `PANEL_CATALOG_WITH_APPS` / `PANEL_CATALOG` (name, icon, description), `resolvePanelOrder`, `PanelOrderService` and `app-module-card`; never a second list.

**Recommended order (T99, set by Rafael for every store):** `dashboard`, `pos`, `orders`, `products`, `customers`, `inventory`, `dispatch`, `finance`, `ecommerce` («Tienda en línea» or «Apps»), `marketing`, the industry modules together (`memberships`, `manufacturing`, `hospitality`, `restaurant_ops`), `documents`, `flows`, `reports`, `analytics`, `help`, `settings`. The cards of a role's permissions (`PERMISSION_MODULES`) follow it.

**The first screen is not the menu order.** `firstActiveModuleRoute` lands on the first module the person can open following: their saved order → the store's → `LANDING_MODULES` (`panel-order.util.ts`), where the industry modules go right after Órdenes. So a waiter without the POS starts in Mesas although Restaurante is lower in the menu. Changing `RECOMMENDED_PANEL_ORDER` never moves anybody's first screen; a new module goes in both lists (`panel-order.util.spec.ts` fails otherwise). «Pantalla de inicio» wins over all of this.

## What each person hides (`panel_hidden`, QUI-1392)

Anybody hides or shows, only in their own menu, what they can already see. It is a layer apart: «Mi panel» never writes `panel_ui`, and an admin's change never touches what the person hid.

- Stored in `user_settings.config.panel_hidden[STORE_ADMIN | ORG_ADMIN]`, same shape as the order. Written only by `PUT /auth/panel-hidden`; every other write of `config` keeps it.
- The server saves every known key as asked, for any role, and never checks whether it is on: that is the menu's rule, and a second copy silently dropped entries the person did see. Only `OWNER_KEPT_ENTRIES` are left out for the owner. Hiding the whole panel = 400 `AUTH_PANEL_HIDDEN_001`.
- Showing never opens access: `hideMenuItems` runs after every other filter and only removes. Hiding is not a permission either: guards ignore it and a link still opens the screen.
- Never without a menu: if everything would go, nothing is hidden. The owner keeps `OWNER_KEPT_ENTRIES`.
- Keys are `orderKey` in the store and `hideKey` in the organization menu (`panelEntryKey`); the organization has no order. A new entry needs its key in `ORG_PANEL_NODES` or `RECOMMENDED_PANEL_ORDER`, and in `PANEL_ENTRY_SWITCHES` when its `panel_ui` key has another name (tests fail otherwise).
- `availableTree$` = what the person may see, sorted; `filteredTree$` = the same without what they hid (sidebar, favorites, home). To decide what somebody can open (e.g. the Configuración center) read `availableTree$`.

## Industry rules (single source)

All per-industry rules live in `apps/frontend/src/app/shared/constants/industry-modules.constant.ts` (`INDUSTRY_HIDDEN_MODULES`). Never inline in `MenuFilterService`, `store-user-edit-modal` or any component.

To add one: add the key to the relevant industries' arrays (inverse gating = list it in every industry except the owner one); verify the key exists in `APP_MODULES.STORE_ADMIN`. Nothing else changes. Industries enum (`StoreIndustry`, Postgres `industry_enum[]`, default `['retail']`) is additive only; DTOs keep `@ArrayMinSize(1)`.

## Gating of config surfaces (`STORE_ADMIN`)

For keys hidden by industry or by store panel UI: render the toggle **disabled** (not hidden) with badge "Industria" (precedence) or "Tienda", and **exclude it from the save diff** so the stored user value survives if the ceiling is lifted. «Módulos de la tienda» disables industry-hidden toggles and saves only OFF keys.

## Checklist — add a module/submodule

1. Record both plan decisions.
2. Add key to `PANEL_UI_FALLBACK` (`apps/backend/src/common/services/default-panel-ui.service.ts`) under the right `app_type` with decision #1 value. Seed `default_templates.user_settings_default` optional.
3. Add key to `APP_MODULES` (`app-modules.constant.ts`) under the right parent (`children[]`). Without it admins cannot toggle it per user (#1 cause of "visible but not configurable").
4. Map the label in `MenuFilterService.moduleKeyMap` and register the key/route in `store-module-catalog.constant.ts` (also feeds `resolveKeysForRoute()` for `panelUiGuard`).
5. Add the menu item to the owning layout and the lazy route (`vendix-frontend-routing`).
6. Give the entry its `orderKey` and put that key in its recommended place in **both** copies of `panel-order.ts` and in `LANDING_MODULES`; add its line in `panel-catalog.constant.ts` if `APP_MODULES` has no description. `panel-order.util.spec.ts` and `panel-order.parity.spec.ts` fail otherwise. Saved orders need no migration.
7. Add backend permission + guard for its APIs.
8. If industry-specific, add the rule in `INDUSTRY_HIDDEN_MODULES`.

Submodule keys follow `parent_child` (`orders_sales`, `settings_domains`) unless existing code differs. Drift tests: `menu-filter.service.spec.ts`, `apps/backend/src/common/services/default-panel-ui.service.spec.ts`.

## Related

`vendix-permissions`, `vendix-settings-system`, `vendix-subscription-gate`, `vendix-frontend-routing`, `vendix-operating-scope`, `vendix-fiscal-scope`, `vendix-restaurant-ops`, `how-to-plan`.
