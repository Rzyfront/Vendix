---
name: vendix-frontend-data-display
description: >
  Responsive data display patterns using TableComponent, ItemListComponent, and
  ResponsiveDataViewComponent. Trigger: When displaying lists of records, creating
  responsive admin tables, or configuring mobile card views.
license: Apache-2.0
metadata:
  author: rzyfront
  version: "2.4"
  scope: [root]
  auto_invoke: "Displaying data lists, implementing responsive tables, creating mobile card views"
---

# Vendix Frontend Data Display

Use for record lists (products, orders, customers, roles, plans, invoices), responsive tables + mobile cards, and `TableColumn` / `TableAction` / `ItemListCardConfig` config. Check the component READMEs in `apps/frontend/src/app/shared/components/{table,item-list,responsive-data-view}/` first.

Detail: `references/api.md` (inputs/outputs, column/action/card catalog, multi-selection; read on demand).

## Component choice

| Need | Component |
| --- | --- |
| Desktop table only | `TableComponent` (`app-table`) |
| Mobile cards only | `ItemListComponent` (`app-item-list`) |
| Both (default for admin lists) | `ResponsiveDataViewComponent` (`app-table` in `hidden md:block`, `app-item-list` in `block md:hidden`) |

## Mandatory — server-side pagination on every list

No list is loaded whole and rendered client-side.

1. Backend accepts `page`/`limit` and returns `ResponseService.paginated()` → `{ success, message, data, meta: { total, page, limit, totalPages, hasNextPage, hasPreviousPage } }`.
2. Frontend service types it as `PaginatedApiResponse<T>`.
3. Parent owns `filters = signal({ page, limit })` (reset `page` to 1 on any search/filter change), `totalItems` from `meta.total`, `totalPages = computed(...)`, `onPageChange(page)`.
4. `<app-pagination>` (`shared/components/pagination/`) right after the data view. It self-hides when `totalPages <= 1`; no `@if`.

Reference: `apps/frontend/src/app/private/modules/store/price-tiers/pages/price-tiers-list-page/price-tiers-list-page.component.ts`.

Exceptions only: embedded child rows of an already paginated parent (dispatch-note items, layaway installments), or reference data hard-limited by the backend (e.g. `getRecentAuditLog(orgId, 10)`). Any other exception → `// Pagination exception:` comment in the component and call it out in the PR.

## Rules

- `cardConfig` is required on `ResponsiveDataView`; `actions` are shared by table and cards (override mobile with `mobileActions`).
- Row actions always live in ONE `⋯` button with a menu (`app-row-actions-menu`, default `actionsDisplay: 'dropdown'`): bold label, small description (`tooltip`), `disabledReason` when disabled, `danger` last. Cards with a single visible action keep a direct button. Tables with their own cells use `<app-row-actions-menu [actions] [item]>`; never loose row buttons.
- A row with a detail opens it on click (and Enter/Space). Mark the action that opens it (Ver/Editar/Abrir) with `opensDetail: true`: the row runs that same action and respects its `show`/`disabled`. Use `(rowClick)` only when no action opens the detail; never both. Custom `<tr>`: `(appRowClick)` from `RowClickDirective`. Controls inside the row keep their own click.
- Use `priority` on columns to control mobile/tablet hiding.
- Money transforms via `vendix-currency-formatting`; dates via `vendix-date-timezone`; icons must be registered (`vendix-frontend-icons`).
- Row multi-selection: prefer the built-in `selectable` + `[(selectedIds)]` over a custom checkbox column.
- Visual style is Soft UI (`vendix-ui-ux` → `references/soft-ui.md`): status cells use `<app-badge>` semantic variants (never hand-built or fixed-palette badges); custom cards/cells use `rounded-2xl` cards, 1px `border-border`, and the icon-button recipe (24/28px, `rounded-md`, tinted); tokens only, no hardcoded CSS.

## Related

`vendix-frontend-standard-module`, `vendix-frontend-icons`, `vendix-date-timezone`, `vendix-currency-formatting`, `vendix-bulk-operations`, `vendix-backend`.
