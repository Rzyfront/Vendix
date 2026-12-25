# Panel UI — frontend surfaces, diagnosis, catalog

## Key files

- `apps/frontend/src/app/core/services/menu-filter.service.ts` — `filterMenuItems`, `moduleKeyMap`, `diagnose()` / `diagnoseModule()`, `passesAuthorizationGates()`, `authorizationGates$`
- `apps/frontend/src/app/shared/constants/industry-modules.constant.ts` — `STORE_INDUSTRIES`, `StoreIndustry`, `INDUSTRY_HIDDEN_MODULES`, `getModulesHiddenByIndustries()`
- `apps/frontend/src/app/shared/constants/app-modules.constant.ts` — `APP_MODULES` (editable catalog)
- `apps/frontend/src/app/shared/constants/store-module-catalog.constant.ts` — `STORE_MODULE_BY_KEY`, `resolveStoreModule()`
- `apps/frontend/src/app/shared/components/panel-ui-modules-editor/panel-ui-modules-editor.component.ts`
- `apps/frontend/src/app/core/store/auth/auth.selectors.ts` / `auth.facade.ts` (`selectUserIndustries`, `userIndustries$` / `userIndustries`, `markPanelUiSeen`)
- Layouts: `apps/frontend/src/app/private/layouts/store-admin/store-admin-layout.component.ts`, `.../organization-admin/organization-admin-layout.component.ts`
- `apps/frontend/src/app/core/models/store-settings.interface.ts` (`GeneralSettings.industries`)
- Order (QUI-1392): `shared/constants/panel-order.ts`, `shared/constants/panel-catalog.constant.ts`, `core/utils/panel-order.util.ts`, `core/services/panel-order.service.ts`, `shared/components/module-card/`
- «Mi panel»: `shared/components/my-profile/my-profile-panel.component.ts`. Store: `private/modules/store/settings/center/editors/modules.editor.ts`

## `PANEL_CATALOG` — what a sorting screen must know

- `key` is the `orderKey`; the switches are in `panelKeys`. They can be shared: «Asistente fiscal» borrows `settings`, «Historial de cargas» borrows `settings_general`, several hotel entries share `hospitality_reservations`. Switching one off affects the others.
- `sectionKey` (`panelUiSectionKey` in the menu) is a second key that must also be on: «Cajas» needs `settings`. With it off the card shows off, without switch, «Va con «Configuración»».
- «Finanzas» has no switch of its own (`panelKeys: []`), nor do screens opened by permission alone.
- The third level of `APP_MODULES` (tabs of invoicing, accounting, payroll) has a switch but no order.
- `ecommerce` is «Tienda en línea» or the «Apps» group, depending on the store (`PANEL_CATALOG_WITH_APPS`).

## Industry snapshot fallback

```ts
const industries = storeSettings?.general?.industries?.length
  ? storeSettings.general.industries
  : (loginIndustries?.length ? loginIndustries : ['retail']);
```

JWT is NOT extended with `industries`; settings is the source of truth. Industries (`STORE_INDUSTRIES`): `retail | restaurant | manufacturing | service | gym | construction`. Current map (inverse gating: a suite is visible only for its industry): `restaurant_ops` → restaurant; `memberships` → gym; `orders_reservations` → service; `orders_contracts` → construction; dispatch suite (`dispatch`, `orders_dispatch_*`, `dispatch_fleet`, `settings_shipping`, `analytics_dispatch`, `reports_dispatch`) → retail only. Read the constant for the live list.

## Diagnosis — `diagnose()`

`isMenuItemVisible()` = `this.diagnose(menuItem).visible`. Returns `{ visible, blockedBy, detail (Spanish), fixPath }`; `blockedBy` ∈ `fiscal_scope | fiscal_area | operating_scope | industry | store_panel_ui | store_type | user_panel_ui | subscription | permission | empty`. First blocker in chain order wins (root cause).

`diagnoseModule(key, menuItems?)` gives the same verdict by key; pass the menu tree when available (without it only key-driven layers run). Backs Vexi `ui_why_hidden`.

Authorization prefilters (entries without own key: `/admin/settings/users`, `/admin/pqrs`, `/admin/settings/vexi`) live in `passesAuthorizationGates()`, shared by `filterMenuItems` and `diagnose`. Their inputs must be in `authorizationGates$`.

Unmapped leaf (no `moduleKeyMap`, no children) is dropped by `filterItemsRecursive` while `diagnose()` reports it visible. Intentionally key-less entries: `alwaysVisible: true` + gate in `passesAuthorizationGates()` (as `/admin/settings/vexi`).

## Home screen, favorites and compact menu (QUI-1395)

Per person, never permissions. `user_settings.config.start_menu.STORE_ADMIN` (`PUT auth/settings/start-menu`; `PUT auth/settings` ignores the key) holds routes of the menu. `StartMenuService` + pure functions in `core/utils/start-menu.util.ts` read the ALREADY FILTERED tree (`filteredTree$`), so they never show or open a hidden module.

- Only landing on `/admin` uses the home screen (`firstActiveModuleRedirectGuard`); the target then runs its own guards. Without one, and in guard fallbacks, `firstActiveModuleRoute` decides (saved order, else `LANDING_MODULES`, not the recommended menu order). A home refused by its guard falls back after 3 attempts.
- The sidebar gets favorites in its own input (`[favorites]`), outside `menuItems`.
- `MenuCompactService` (localStorage, per user and device) drives `[collapsed]` in the three admin layouts; opening a group uses `expandForNow()` and does not change the choice; choosing an entry (`itemChosen`) calls `restore()`. On phones the menu is always full.
- The registered tree is dropped on every environment switch (`registerStoreSwitchReset`): entry guards run before the new layout mounts, so they read the cold store tree, never the organization menu.

## Module catalog — key, not label

The sidebar joins `allMenuItems` ↔ `APP_MODULES` ↔ `PANEL_UI_FALLBACK` by Spanish label, and labels collide ("Inventario", "Productos", "Clientes", "Reseñas", "Compras", "Ventas", "Resumen", "Financiero", "Contabilidad", "Nómina"). `resolveStoreModule()`: exact key → exact label (single hit) → single substring hit → `null` on ambiguity (intended).

Drift tests: `menu-filter.service.spec.ts` (`MODULE_ROUTES` ⊆ `APP_MODULES` both ways); `apps/backend/src/common/services/default-panel-ui.service.spec.ts` parses backend fallback + frontend constant with `readFileSync` (backend/frontend drift).

## `app-panel-ui-modules-editor` (single editor of what is on)

Storage-agnostic. Turns `panel_ui` into cards (`panel-modules-tree.ts`: grouping and cascade) and draws them with `app-panel-cards` (search, drag, keyboard, announcements, preview). `app-panel-cards` knows no storage or `panel_ui`: it takes `PanelCard[]` and emits `toggled` and `moved`.

| Member | Meaning |
| --- | --- |
| `appType` (required) | Panel to render |
| `value` (required) | Resolved `Record<string,boolean>`; absent / `true` = on |
| `hiddenByIndustry` / `hiddenByStore` / `hiddenByStoreType` / `hiddenByKitchen` | Gated keys → off, disabled + badge "Industria"/"Tienda"/"Tipo de tienda"/"Cocina física" |
| `keptByOwner` | Entries that, when off, say «Visible para el dueño» |
| `order` | Resolved `PanelOrder`; without it there is no grip |
| `preview` | «Así se verá el menú», only on wide screens |
| `appsEnabled` | `store_settings.apps.enabled`: «Apps» group or «Tienda en línea» |
| `searchable`, `readOnly` | UI toggles |
| `valueChange` (output) | Full map for the `app_type`, omitting gated keys |
| `orderChange` (output) | `{ module, keys }`: the list that changed; apply with `changePanelOrder` |
| `[slot=actions]` | Buttons next to the search |

| Consumer | Sorts | Save semantics |
| --- | --- | --- |
| `settings/center/editors/modules.editor` («Módulos de la tienda») | Yes | on/off as part of the store settings; the order through `PanelOrderService.saveStoreOrder`, both with the same «Guardar cambios» |
| `general-settings-form` | No | emits `{ STORE_ADMIN: { key:false } }` (only OFF keys) |
| `private/modules/store/settings/users/components/store-user-edit-modal` | No | `buildPanelUIDiff` vs `originalPanelUI`, excludes gated |
| `private/modules/organization/users/components/user-config-modal` | No | full nested map; `STORE_ECOMMERCE`/`VENDIX_LANDING` on "Avanzado (JSON)" |
| `super-admin/tenants/config/pages/tenant-modules` | No | what the tenant screen saves |

«Mi panel» (`my-profile-panel`) uses `app-panel-cards` directly: its cards are the menu the person already sees and its switches write `panel_hidden`.

Gating applies to `STORE_ADMIN` only (industries are store-scoped; `ORG_ADMIN` untouched).

## Store-level panel UI

`store_settings.settings.panel_ui` reuses `PanelUISettings` (same nested shape, usually only `STORE_ADMIN`). Absent = allowed; `false` = hidden store-wide; `true` = no-op. Persisted via existing settings PUT. Capped by industry: industry-hidden toggles are disabled in the store card.
