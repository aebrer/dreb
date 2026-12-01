/**
 * The dashboard's single layout breakpoint as a reactive signal, for the few
 * layouts whose DOM (not just CSS) differs on narrow screens. CSS uses the same
 * `@media (max-width: 700px)` query.
 */

import { type Accessor, createSignal, onCleanup } from "solid-js";

export const NARROW_VIEWPORT_QUERY = "(max-width: 700px)";

/**
 * Whether the viewport is currently ≤700px wide, tracking breakpoint crossings.
 * Must be called inside a reactive owner; its listener is removed on cleanup.
 * Without `matchMedia` (non-browser hosts) the viewport counts as wide.
 */
export function createNarrowViewport(): Accessor<boolean> {
	const media = typeof window.matchMedia === "function" ? window.matchMedia(NARROW_VIEWPORT_QUERY) : undefined;
	const [narrow, setNarrow] = createSignal(media?.matches ?? false);
	const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
	media?.addEventListener("change", onChange);
	onCleanup(() => media?.removeEventListener("change", onChange));
	return narrow;
}
