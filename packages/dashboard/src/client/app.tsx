/**
 * App root — routes between screens, owns the store lifecycle, renders the
 * global toast region and the browser tab attention badge.
 */

import { createEffect, createMemo, type JSX, Match, onCleanup, onMount, Switch } from "solid-js";
import { ToastRegion } from "./components/common.js";
import { AutomateScreen } from "./screens/automate.js";
import { AutomationRecordRoute } from "./screens/automation-record.js";
import { FilesScreen } from "./screens/files.js";
import { FleetScreen } from "./screens/fleet.js";
import { MemoriesScreen } from "./screens/memories.js";
import { PairingScreen } from "./screens/pairing.js";
import { SessionScreen } from "./screens/session.js";
import { SettingsScreen } from "./screens/settings.js";
import { SubagentScreen } from "./screens/subagent.js";
import { pendingQuestionsReason, resolveUiRequest } from "./state/reducer.js";
import { createAppStore } from "./state/store.js";

const SERVICE_WORKER_READY_TIMEOUT_MS = 5000;

function serviceWorkerReadyWithTimeout(ready: Promise<ServiceWorkerRegistration>): Promise<ServiceWorkerRegistration> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		ready,
		new Promise<never>((_, reject) => {
			timeout = setTimeout(() => reject(new Error("service worker not ready")), SERVICE_WORKER_READY_TIMEOUT_MS);
		}),
	]).finally(() => {
		if (timeout) clearTimeout(timeout);
	});
}

export function App(): JSX.Element {
	const store = createAppStore();

	onMount(() => {
		store.start();
		// The service worker's notificationclick handler focuses an open client
		// and posts a navigate-session message so the already-open dashboard jumps
		// to the session that needs attention. (When no client is open, the SW
		// opens ./#session/<key> and the store's hashchange routing handles it.)
		if ("serviceWorker" in navigator) {
			navigator.serviceWorker.addEventListener("message", (event) => {
				if (event.data?.type === "navigate-session" && typeof event.data.sessionKey === "string") {
					const key = event.data.sessionKey;
					// Validate the session still exists before routing to it. A
					// notification can be clicked after its session was deleted/stopped
					// (the SW carries the stale key in notification.data); navigating
					// blindly lands on a blank session view with no signal the session
					// is gone. Fall back to fleet for a stale key.
					const known = Boolean(store.sessions[key]) || store.fleet().runtimes.some((r) => r.key === key);
					store.navigate(known ? { screen: "session", key } : { screen: "fleet" });
				}
			});
			// Register the SW for notifications + installability. Stable root-relative
			// URL (never content-hashed) so browsers fetch the latest copy and compare
			// byte-for-byte. Only available in secure contexts (HTTPS or localhost).
			// Errors are logged, never fatal — the in-tab ◆ badge still works.
			navigator.serviceWorker.register("./sw.js").catch((err) => {
				console.warn("dashboard: service worker registration failed", err);
			});
		}
	});
	onCleanup(() => store.stop());

	// Browser tab badge: needs-attention marker in the title.
	const pendingAttention = new Set<string>();
	const notifiedAttention = new Set<string>();
	const hasCurrentAttention = (key: string): boolean => {
		const runtime = store.fleet().runtimes.find((item) => item.key === key);
		return Boolean(runtime?.needsAttention || store.sessions[key]?.needsAttention);
	};
	createEffect(() => {
		const sessionAttention = new Map<string, { name: string; reason: string }>();
		for (const runtime of store.fleet().runtimes) {
			if (runtime.needsAttention) {
				sessionAttention.set(runtime.key, {
					name: runtime.state.sessionName ?? runtime.state.sessionId.slice(0, 8),
					reason: "needs attention",
				});
			}
		}
		for (const session of Object.values(store.sessions)) {
			if (session.needsAttention) {
				sessionAttention.set(session.key, {
					name: session.sessionName ?? session.title ?? session.key,
					reason:
						pendingQuestionsReason(session.uiRequests) ??
						session.statusEntries.find((s) => s.tone === "error")?.text ??
						"needs attention",
				});
			}
		}
		const attention = sessionAttention.size > 0;
		const route = store.route();
		const currentSessionKey = route.screen === "session" || route.screen === "subagent" ? route.key : undefined;
		const currentSession = currentSessionKey ? store.sessions[currentSessionKey] : undefined;
		const currentRuntime = currentSessionKey
			? store.fleet().runtimes.find((runtime) => runtime.key === currentSessionKey)
			: undefined;
		const displayName = currentSession?.title ?? currentSession?.sessionName ?? currentRuntime?.state.sessionName;
		const base = displayName ? `${displayName} — dreb` : "dreb";
		document.title = attention ? `◆ ${base}` : base;

		for (const [key, item] of sessionAttention) {
			if (notifiedAttention.has(key) || pendingAttention.has(key)) continue;
			// Notifications through the service worker (registration.showNotification)
			// — the only path that works on Android Chrome (which removed the page
			// Notification constructor) and on iOS (installed PWA only). Gated exactly
			// as before: permission granted + page hidden. Click handling lives in the
			// SW (notificationclick): it focuses/open a client and posts a navigate
			// message (handled below). The in-tab ◆ badge above is the no-SW fallback.
			// Track in-flight dispatches separately from successful notifications: a
			// pending key prevents duplicate callbacks on a slow/non-activating SW,
			// failures clear pending for retry, and successes become notified only while
			// the session still needs attention.
			if (
				typeof Notification !== "undefined" &&
				Notification.permission === "granted" &&
				document.visibilityState !== "visible" &&
				"serviceWorker" in navigator
			) {
				pendingAttention.add(key);
				serviceWorkerReadyWithTimeout(navigator.serviceWorker.ready)
					.then((reg) =>
						reg.showNotification(`dreb — ${item.name}`, {
							body: item.reason,
							tag: key,
							data: { sessionKey: key },
						}),
					)
					.then(() => {
						pendingAttention.delete(key);
						if (hasCurrentAttention(key)) notifiedAttention.add(key);
						else notifiedAttention.delete(key);
					})
					.catch((err) => {
						pendingAttention.delete(key);
						console.warn("dashboard: showNotification failed", err);
					});
			}
		}
		for (const key of [...notifiedAttention]) {
			if (!sessionAttention.has(key)) notifiedAttention.delete(key);
		}
		for (const key of [...pendingAttention]) {
			if (!sessionAttention.has(key)) pendingAttention.delete(key);
		}
	});

	// Session-local toasts render as transcript banners while that parent session
	// (or one of its subagents) is viewed. Everything else stays app-global.
	const allToasts = () => {
		const route = store.route();
		const viewedKey = route.screen === "session" || route.screen === "subagent" ? route.key : undefined;
		return [
			...Object.values(store.sessions).flatMap((session) =>
				session.key === viewedKey ? [] : session.toasts.map((toast) => ({ ...toast, sessionKey: session.key })),
			),
			...store.notices(),
		].slice(-5);
	};

	// Screen-local state and onMount hydration belong to an identity, not just a
	// screen type. Capture that identity in the keyed callback: even async work
	// finishing after disposal must never read the next route's key. Ignore
	// duplicate hash events so the same identity does not lose its local state.
	const sessionKey = createMemo(() => {
		const route = store.route();
		return route.screen === "session" ? route.key : undefined;
	});
	const automationRoute = createMemo(
		() => {
			const route = store.route();
			return route.screen === "automation" ? route : undefined;
		},
		undefined,
		{ equals: (a, b) => a?.runId === b?.runId && a?.ref === b?.ref },
	);
	const subagentRoute = createMemo(
		() => {
			const route = store.route();
			return route.screen === "subagent" ? route : undefined;
		},
		undefined,
		{ equals: (a, b) => a?.key === b?.key && a?.agentId === b?.agentId },
	);

	return (
		<>
			<Switch fallback={<FleetScreen store={store} />}>
				<Match when={store.route().screen === "automate"}>
					<AutomateScreen store={store} />
				</Match>
				<Match when={automationRoute()} keyed>
					{(route) => <AutomationRecordRoute store={store} runId={route.runId} record={route.ref} />}
				</Match>
				<Match when={sessionKey()} keyed>
					{(key) => <SessionScreen store={store} sessionKey={key} />}
				</Match>
				<Match when={subagentRoute()} keyed>
					{(route) => <SubagentScreen store={store} sessionKey={route.key} agentId={route.agentId} />}
				</Match>
				<Match when={store.route().screen === "files"}>
					<FilesScreen store={store} initialPath={(store.route() as { path?: string }).path} />
				</Match>
				<Match when={store.route().screen === "memories"}>
					<MemoriesScreen store={store} />
				</Match>
				<Match when={store.route().screen === "settings"}>
					<SettingsScreen
						store={store}
						target={(store.route() as { target?: "scoped-models" }).target}
						routeScopedModelsCwd={(store.route() as { cwd?: string }).cwd}
					/>
				</Match>
				<Match when={store.route().screen === "pairing"}>
					<PairingScreen store={store} />
				</Match>
			</Switch>
			<ToastRegion toasts={allToasts()} onDismiss={(id) => store.dismissToast(id)} />
		</>
	);
}

export { resolveUiRequest };
