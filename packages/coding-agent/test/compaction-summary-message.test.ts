import { beforeAll, describe, expect, it, vi } from "vitest";
import { createCompactionSummaryMessage } from "../src/core/messages.js";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

vi.mock("../src/modes/interactive/components/keybinding-hints.js", () => ({
	keyText: () => "ctrl+o",
}));

describe("CompactionSummaryMessageComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("shows the cache hit rate on the collapsed line", () => {
		const comp = new CompactionSummaryMessageComponent(
			createCompactionSummaryMessage("summary text", 52410, "2025-01-01T00:00:00Z", 0.999),
		);
		const rendered = comp.render(120).join("\n");
		expect(rendered).toContain("99.9% cache hit");
		expect(rendered).toContain("52,410");
	});

	it("shows the cache hit rate in the expanded header", () => {
		const comp = new CompactionSummaryMessageComponent(
			createCompactionSummaryMessage("summary text", 52410, "2025-01-01T00:00:00Z", 0.9),
		);
		comp.setExpanded(true);
		const rendered = comp.render(120).join("\n");
		expect(rendered).toContain("90.0% cache hit");
		expect(rendered).toContain("summary text");
	});

	it("omits the cache hit rate when undefined", () => {
		const comp = new CompactionSummaryMessageComponent(
			createCompactionSummaryMessage("summary text", 52410, "2025-01-01T00:00:00Z"),
		);
		const rendered = comp.render(120).join("\n");
		expect(rendered).not.toContain("cache hit");
	});
});
