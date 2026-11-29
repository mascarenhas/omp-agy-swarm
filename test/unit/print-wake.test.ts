import { expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgAsyncPrintWake as printWake } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { leasePrintWake } from "../../src/runtime/print-wake.ts";

const own = (s: Settings): unknown => (s.overlayLayers().overrides.async as { printWake?: boolean } | undefined)?.printWake;

test("print-wake lease restores the exact own slot on last release, not the first", () => {
	for (const prior of [false, undefined] as const) {
		const settings = Settings.isolated(prior === undefined ? {} : { "async.printWake": prior });
		if (prior === undefined) printWake.set(settings, false);
		expect(own(settings)).toBe(prior);
		expect(printWake.get(settings)).toBe(false);
		const one = leasePrintWake(settings, printWake);
		const two = leasePrintWake(settings, printWake);
		expect(one).toBeFunction();
		expect(two).toBeFunction();
		expect(own(settings)).toBe(true);
		one?.();
		one?.();
		expect(printWake.get(settings)).toBe(true);
		two?.();
		expect(own(settings)).toBe(prior);
		expect(printWake.get(settings)).toBe(false);
	}
});

test("a print-wake lease does not edit existing true, later overrides, or persisted values", () => {
	const defaultTrue = Settings.isolated();
	expect(leasePrintWake(defaultTrue, printWake)).toBeUndefined();
	expect(own(defaultTrue)).toBeUndefined();
	const explicit = Settings.isolated({ "async.printWake": true });
	expect(leasePrintWake(explicit, printWake)).toBeUndefined();
	expect(own(explicit)).toBe(true);
	const settings = Settings.isolated();
	printWake.set(settings, false);
	const release = leasePrintWake(settings, printWake);
	expect(release).toBeFunction();
	expect(own(settings)).toBe(true);
	printWake.override(settings, false);
	release?.();
	expect(own(settings)).toBe(false);
	printWake.clearOverride(settings);
	const releaseAgain = leasePrintWake(settings, printWake);
	expect(releaseAgain).toBeFunction();
	expect(own(settings)).toBe(true);
	printWake.set(settings, true);
	releaseAgain?.();
	expect(own(settings)).toBeUndefined();
	expect(printWake.get(settings)).toBe(true);
});
