/** Native sorting controls shared by Fleet section/table headings, not session sidebars. */
import { type JSX, Show } from "solid-js";
import { DEFAULT_FLEET_SORT, FLEET_SORT_OPTIONS, type FleetSortKey, isFleetDateSort } from "../state/fleet-sorting.js";
import { fleetSort, setFleetSort } from "../state/preferences.js";

type SortKey = Exclude<FleetSortKey, "default">;

/** The short visible label of each sortable heading, shared by every place that names the key. */
export const FLEET_SORT_HEADER_LABELS: Readonly<Record<SortKey, string>> = {
	name: "Session",
	created: "Created",
	started: "Started",
	activity: "Last activity",
	path: "Project",
};

export function fleetColumnSort(key: SortKey): "ascending" | "descending" | undefined {
	return fleetSort().key === key ? (fleetSort().direction === "asc" ? "ascending" : "descending") : undefined;
}

export function FleetSortHeader(props: { sortKey: SortKey }): JSX.Element {
	const active = () => fleetSort().key === props.sortKey;
	const direction = () => (fleetSort().direction === "asc" ? "ascending" : "descending");
	const name = () => FLEET_SORT_OPTIONS.find((option) => option.key === props.sortKey)!.label;
	return (
		<button
			type="button"
			class="fleet-sort-header"
			classList={{ active: active() }}
			data-sort-key={props.sortKey}
			data-sort-direction={active() ? fleetSort().direction : undefined}
			aria-pressed={active()}
			aria-label={`Sort by ${name()}${active() ? `, ${direction()}` : ""}`}
			title={`${name()}. ${active() ? `Currently ${direction()}. Click to reverse.` : "Click to sort."}`}
			onClick={() => {
				const direction = active()
					? fleetSort().direction === "asc"
						? "desc"
						: "asc"
					: isFleetDateSort(props.sortKey)
						? "desc"
						: "asc";
				setFleetSort({ key: props.sortKey, direction });
			}}
		>
			{FLEET_SORT_HEADER_LABELS[props.sortKey]}
			<span class="fleet-sort-arrow" aria-hidden="true">
				{active() ? (fleetSort().direction === "asc" ? "↑" : "↓") : "↕"}
			</span>
		</button>
	);
}

export function FleetSortReset(): JSX.Element {
	return (
		<button
			type="button"
			class="btn btn-small fleet-sort-reset"
			aria-label="Reset Fleet sorting"
			title="Return to Default: stable live project/start order and newest-first past sessions"
			disabled={fleetSort().key === "default"}
			onClick={() => setFleetSort(DEFAULT_FLEET_SORT)}
		>
			Reset
		</button>
	);
}

/**
 * Narrow-screen disclosure for a panel of sort headers. Shows the active key and
 * direction while closed, so a non-default order is never invisible.
 */
export function FleetSortToggle(props: { expanded: boolean; controls: string; onToggle: () => void }): JSX.Element {
	const active = () => {
		const { key, direction } = fleetSort();
		return key === "default" ? undefined : { label: FLEET_SORT_HEADER_LABELS[key], direction };
	};
	return (
		<button
			type="button"
			class="btn btn-small fleet-panel-toggle fleet-sort-toggle"
			classList={{ "fleet-panel-toggle-active": !!active() }}
			aria-expanded={props.expanded}
			aria-controls={props.controls}
			aria-label={
				active()
					? `Sort: ${active()!.label}, ${active()!.direction === "asc" ? "ascending" : "descending"}`
					: "Sort: Default"
			}
			onClick={() => props.onToggle()}
		>
			<Show when={active()} fallback="sort">
				{(current) => (
					<>
						{current().label}
						<span class="fleet-sort-arrow" aria-hidden="true">
							{current().direction === "asc" ? "↑" : "↓"}
						</span>
					</>
				)}
			</Show>
		</button>
	);
}
