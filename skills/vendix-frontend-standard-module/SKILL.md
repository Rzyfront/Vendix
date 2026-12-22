---
name: vendix-frontend-standard-module
description: >
  Standard mobile-first admin list module layout for Vendix: stats, sticky search/header,
  Card wrapper, and ResponsiveDataView. Trigger: When creating or refactoring STORE_ADMIN,
  SUPER_ADMIN, or other private admin list modules.
license: Apache-2.0
metadata:
  author: rzyfront
  version: "2.3"
  scope: [root]
  auto_invoke: "Creating or refactoring standard admin modules (stats + table)"
---

## When to Use

- Creating or refactoring CRUD/list modules such as products, orders, customers, roles, plans, or subscriptions.
- Standardizing a private admin page around stats, search/filter controls, and `ResponsiveDataViewComponent`.
- Deciding whether a page should use the standard list pattern or the form/detail `app-sticky-header` pattern.

## Current References

- `apps/frontend/src/app/private/modules/store/products/products.component.ts`
- `apps/frontend/src/app/private/modules/store/products/components/product-list/product-list.component.html`
- `apps/frontend/src/app/private/modules/store/orders/components/orders-list/orders-list.component.html`
- `apps/frontend/src/app/private/modules/store/settings/roles/store-roles-settings.component.ts`
- `apps/frontend/src/app/private/modules/store/settings/roles/components/store-roles-list.component.ts`

Products is a strong reference for list layout and product cards, but it is not a perfect forms or signals reference. For forms, prefer settings/general and typed subscription pages.

## Standard Layout

The parent page owns stats and module-level state. The child list component owns search/filter UI and the data view.

```html
<div class="w-full">
  <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
    <app-stats
      title="Products"
      [value]="stats().total"
      smallText="Products in catalog"
      iconName="package"
      iconBgColor="bg-blue-100"
      iconColor="text-blue-500"
    />
  </div>

  <app-product-list
    [items]="products()"
    [loading]="loading()"
    (edit)="onEdit($event)"
    (delete)="onDelete($event)"
  />
</div>
```

## Sticky Stack

| Layer | Element | Common Classes |
| --- | --- | --- |
| 1 | Stats | `stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent` |
| 2 | Search/filter | `sticky top-[99px] z-10 bg-background ... md:static md:bg-transparent` |
| 3 | Data | `px-2 pb-2 pt-3 md:p-4` inside the card |

`top-[99px]` is common in current standard list modules with sticky stats. It is not universal; adjust only if the actual stats/header height changes.

Under an `app-sticky-header` (it is `sticky top-0` too and sits above the stats), shift both offsets by the header height on mobile: with a tab row the header is ~66px, so stats use `top-header-tabs` and search `top-header-tabs-search` (tokens `--sticky-header-tabs-offset` 69px / `--sticky-header-tabs-search-offset` 168px in `styles.scss`; never hardcode them) (header without tabs: stats `top-[52px]`). Otherwise the header covers the sticky stats on scroll.

## List Component Pattern

```html
<app-card [responsive]="true" [padding]="false">
  <app-list-search-bar
    label="Products"
    [total]="totalItems()"
    itemsName="products"
    placeholder="Search..."
    [filters]="filterConfigs"
    [filterValues]="filterValues()"
    [actions]="dropdownActions"
    (searchChange)="onSearch($event)"
    (filterChange)="onFilterChange($event)"
    (clearAllFilters)="clearFilters()"
    (actionClick)="onActionClick($event)"
  />

  <div class="px-2 pb-2 pt-3 md:p-4">
    <app-responsive-data-view
      [data]="items()"
      [columns]="columns"
      [actions]="actions"
      [cardConfig]="cardConfig"
      [loading]="loading()"
      [sortable]="true"
    />
    <app-pagination
      [currentPage]="filters().page" [totalPages]="totalPages()"
      [total]="totalItems()" [limit]="filters().limit"
      (pageChange)="onPageChange($event)"
    />
  </div>
</app-card>
```

## Rules

- The search row is always `app-list-search-bar` (`shared/components/list-search-bar`, see its README): full-width search, options and buttons on its right, one row on mobile. Never copy its markup.
- Do not repeat the module name above the list: pass it as `label` (screen readers only). Use the visible `title` only on pages with several lists or for a section inside a detail. If the amount shows nowhere else, pass `[total]` + `itemsName` («Buscar en 12 recetas…»).
- Keep the page root unpadded: use `<div class="w-full">`; parent layouts already provide spacing.
- Use `app-card [responsive]="true" [padding]="false"` around list content when matching current store modules.
- Use `ResponsiveDataViewComponent` for mixed desktop/mobile data lists.
- Use `input()`, `output()`, `signal()`, `computed()`, and `inject()` for new Angular code.
- Keep stats to four cards for the standard row unless the product/design requirement says otherwise.
- Use `smallText` on stats where meaningful; it is recommended and common, but `StatsComponent` does not require it in code.
- Do not copy old super-admin roles as the standard pattern; it is a legacy/non-standard layout.
- Visual style is Soft UI (`vendix-ui-ux` → `references/soft-ui.md`): toolbar controls (search, filters, actions, create) share `h-10 sm:h-11` and `rounded-xl`; the create button is the only solid primary, the rest neutral or tinted; tokens only, no hardcoded CSS.

## Mandatory: server-side pagination

Every list page uses the server-side pagination pattern (`ResponseService.paginated()` + `PaginatedApiResponse<T>` + `filters` signal + `<app-pagination>` right after the data view). Rule, steps and exceptions: `vendix-frontend-data-display`. Reference: `apps/frontend/src/app/private/modules/store/price-tiers/pages/price-tiers-list-page/price-tiers-list-page.component.ts`.

## When to Use `app-sticky-header` Instead

Use `app-sticky-header` for form/detail pages with save/cancel actions, such as product create/edit and settings pages. List modules usually use sticky stats plus sticky search instead. Exception: a list module with sub-views (navigation layer 3, see `vendix-ui-ux` → Navigation Hierarchy) puts those sub-views as `[tabs]` of an `app-sticky-header` above its stats and search; never as an `app-scrollable-tabs` row.

## Related Skills

- `vendix-frontend-data-display` - Table, ItemList, and ResponsiveDataView configuration
- `vendix-frontend-stats-cards` - StatsComponent and `.stats-container`
- `vendix-frontend-sticky-header` - Reusable sticky header for form/detail pages
- `vendix-zoneless-signals` - Angular 20 signals and zoneless rules
