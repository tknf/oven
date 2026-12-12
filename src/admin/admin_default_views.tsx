/**
 * The built-in renderer of every `AdminPanel` screen (`admin_panel.tsx`): one
 * function per `AdminScreen` that receives only that screen's view model
 * (`admin_view_models.ts`) and returns its HTML as JSX, composed from the
 * public view components (`AdminLayout`, `AdminResourceListView`, ...). A
 * renderer never receives Hono's `Context`: the handler has already decided
 * the status code, redirects, and headers.
 */
import type { PropsWithChildren } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { FormWidgets } from "../form/form_field.js";
import { AdminAccountsGroupsDeleteView } from "./admin_accounts_groups_delete_view.js";
import { AdminAccountsGroupsFormView } from "./admin_accounts_groups_form_view.js";
import { AdminAccountsGroupsListView } from "./admin_accounts_groups_list_view.js";
import { AdminAccountsUsersDeleteView } from "./admin_accounts_users_delete_view.js";
import { AdminAccountsUsersFormView } from "./admin_accounts_users_form_view.js";
import { AdminAccountsUsersListView } from "./admin_accounts_users_list_view.js";
import { AdminAuditView } from "./admin_audit_view.js";
import { AdminJobsView } from "./admin_jobs_view.js";
import { AdminLayout } from "./admin_layout.js";
import { AdminLoginView } from "./admin_login_view.js";
import { AdminResourceBulkDeleteView } from "./admin_resource_bulk_delete_view.js";
import { AdminResourceDeleteView } from "./admin_resource_delete_view.js";
import { AdminResourceFormView } from "./admin_resource_form_view.js";
import { AdminResourceListView } from "./admin_resource_list_view.js";
import { AdminResourceShowView } from "./admin_resource_show_view.js";
import { AdminSettingsView } from "./admin_settings_view.js";
import { AdminTotpView } from "./admin_totp_view.js";
import type {
	AdminPageViewBase,
	AdminResourceRowView,
	AdminViewModelMap,
} from "./admin_view_models.js";

/** One renderer per screen, each receiving only that screen's view model. */
export type AdminViews = {
	[Screen in keyof AdminViewModelMap]: (vm: AdminViewModelMap[Screen]) => JSX.Element;
};

/** Rebuilds the row record the resource view components read: the display columns plus the primary key. */
const toRowRecord = (row: AdminResourceRowView, primaryKey: string): Record<string, unknown> => ({
	...row.values,
	[primaryKey]: row.id,
});

/** Wraps a screen's body in `AdminLayout`, filled from the shared page fields of its view model. */
const Page = ({ vm, children }: PropsWithChildren<{ vm: AdminPageViewBase }>) => (
	<AdminLayout
		brand={vm.brand}
		nav={vm.nav}
		resourcesLabel={vm.t("index.resources")}
		lang={vm.lang}
		breadcrumbs={vm.breadcrumbs}
		messages={vm.messages}
		userTools={vm.userTools}
		csrfToken={vm.csrfToken}
		currentPath={vm.currentPath}
		t={vm.t}
		assets={vm.assets}
	>
		{children}
	</AdminLayout>
);

/**
 * Builds the built-in renderers, with `widgets` passed to the resource form
 * (parent and inline fields). `AdminPanelOptions.formWidgets` uses it.
 */
export const createAdminDefaultViews = (options: { widgets?: FormWidgets } = {}): AdminViews => ({
	dashboard: (vm) => {
		const { t } = vm;
		return (
			<Page vm={vm}>
				{vm.resources.length > 0 ? (
					<div class="module">
						<h2>{t("index.resources")}</h2>
						<table>
							<caption class="visually-hidden">{t("index.resources")}</caption>
							<tbody>
								{vm.resources.map((resource) => (
									<tr>
										<th scope="row">
											<a href={resource.href}>{resource.label}</a>
										</th>
										<td>
											{resource.addHref !== null ? (
												<a
													class="addlink"
													href={resource.addHref}
													aria-label={t("a11y.addItem", { label: resource.label })}
												>
													{t("action.add")}
												</a>
											) : null}
										</td>
										<td>
											<a
												href={resource.href}
												aria-label={t("a11y.changeItem", { label: resource.label })}
											>
												{t("action.change")}
											</a>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				) : (
					<>
						<h2>{t("dashboard.welcome")}</h2>
						<p>{t("dashboard.empty")}</p>
					</>
				)}
			</Page>
		);
	},
	resourceList: (vm) => (
		<Page vm={vm}>
			<AdminResourceListView
				basePath={vm.basePath}
				resourceKey={vm.resourceKey}
				label={vm.label}
				columns={vm.columns}
				rows={vm.rows.map((row) => toRowRecord(row, vm.primaryKey))}
				primaryKey={vm.primaryKey}
				canCreate={vm.canCreate}
				canUpdate={vm.canUpdate}
				canDelete={vm.canDelete}
				searchEnabled={vm.searchEnabled}
				query={vm.query}
				filters={vm.filters}
				activeFilters={vm.activeFilters}
				sort={vm.sort}
				page={vm.page}
				pageCount={vm.pageCount}
				total={vm.total}
				dateHierarchy={vm.dateHierarchy}
				exportHref={vm.exportHref}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	resourceShow: (vm) => (
		<Page vm={vm}>
			<AdminResourceShowView
				basePath={vm.basePath}
				resourceKey={vm.resourceKey}
				label={vm.label}
				columns={vm.columns}
				row={toRowRecord(vm.row, vm.primaryKey)}
				primaryKey={vm.primaryKey}
				canUpdate={vm.canUpdate}
				canDelete={vm.canDelete}
				t={vm.t}
			/>
		</Page>
	),
	resourceForm: (vm) => (
		<Page vm={vm}>
			<AdminResourceFormView
				basePath={vm.basePath}
				resourceKey={vm.resourceKey}
				label={vm.label}
				mode={vm.mode}
				form={vm.form}
				action={vm.action}
				id={vm.id}
				inlineGroups={vm.inlineGroups}
				csrfToken={vm.csrfToken}
				t={vm.t}
				widgets={options.widgets}
			/>
		</Page>
	),
	resourceDelete: (vm) => (
		<Page vm={vm}>
			<AdminResourceDeleteView
				basePath={vm.basePath}
				resourceKey={vm.resourceKey}
				label={vm.label}
				columns={vm.columns}
				row={toRowRecord(vm.row, vm.primaryKey)}
				primaryKey={vm.primaryKey}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	resourceBulkDelete: (vm) => (
		<Page vm={vm}>
			<AdminResourceBulkDeleteView
				basePath={vm.basePath}
				resourceKey={vm.resourceKey}
				label={vm.label}
				selected={vm.selected}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	login: (vm) => (
		<AdminLoginView
			brand={vm.brand}
			basePath={vm.basePath}
			csrfToken={vm.csrfToken}
			next={vm.next}
			error={vm.error}
			username={vm.username}
			lang={vm.lang}
			t={vm.t}
			assets={vm.assets}
		/>
	),
	totp: (vm) => (
		<AdminTotpView
			brand={vm.brand}
			basePath={vm.basePath}
			csrfToken={vm.csrfToken}
			error={vm.error}
			lang={vm.lang}
			t={vm.t}
			assets={vm.assets}
		/>
	),
	jobs: (vm) => (
		<Page vm={vm}>
			<AdminJobsView
				basePath={vm.basePath}
				pending={vm.pending}
				failed={vm.failed}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	settings: (vm) => (
		<Page vm={vm}>
			<AdminSettingsView
				basePath={vm.basePath}
				flags={vm.flags}
				maintenance={vm.maintenance}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	audit: (vm) => (
		<Page vm={vm}>
			<AdminAuditView basePath={vm.basePath} rows={vm.rows} filter={vm.filter} t={vm.t} />
		</Page>
	),
	accountsUsersList: (vm) => (
		<Page vm={vm}>
			<AdminAccountsUsersListView
				basePath={vm.basePath}
				rows={vm.rows}
				query={vm.query}
				page={vm.page}
				pageCount={vm.pageCount}
				total={vm.total}
				groupsHref={vm.groupsHref}
				t={vm.t}
			/>
		</Page>
	),
	accountsUserForm: (vm) => (
		<Page vm={vm}>
			<AdminAccountsUsersFormView
				basePath={vm.basePath}
				mode={vm.mode}
				action={vm.action}
				id={vm.id}
				values={vm.values}
				permissionOptions={vm.permissionOptions}
				unknownPermissions={vm.unknownPermissions}
				groupOptions={vm.groupOptions}
				error={vm.error}
				passwordError={vm.passwordError}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	accountsUserDelete: (vm) => (
		<Page vm={vm}>
			<AdminAccountsUsersDeleteView
				basePath={vm.basePath}
				id={vm.id}
				username={vm.username}
				label={vm.label}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	accountsGroupsList: (vm) => (
		<Page vm={vm}>
			<AdminAccountsGroupsListView
				basePath={vm.basePath}
				rows={vm.rows}
				usersHref={vm.usersHref}
				t={vm.t}
			/>
		</Page>
	),
	accountsGroupForm: (vm) => (
		<Page vm={vm}>
			<AdminAccountsGroupsFormView
				basePath={vm.basePath}
				mode={vm.mode}
				action={vm.action}
				id={vm.id}
				values={vm.values}
				permissionOptions={vm.permissionOptions}
				unknownPermissions={vm.unknownPermissions}
				error={vm.error}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
	accountsGroupDelete: (vm) => (
		<Page vm={vm}>
			<AdminAccountsGroupsDeleteView
				basePath={vm.basePath}
				id={vm.id}
				name={vm.name}
				csrfToken={vm.csrfToken}
				t={vm.t}
			/>
		</Page>
	),
});

/** The built-in renderers `AdminPanel` uses for every screen without `formWidgets`. */
export const adminDefaultViews: AdminViews = createAdminDefaultViews();
