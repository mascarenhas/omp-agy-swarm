// The §8.2 permission matrix.

import { describe, expect, test } from "bun:test";
import { helperDepth, type Operation, permitted } from "../../src/tools/permissions.ts";

const C = { name: "coordinator", role: "coordinator" as const };
const N = { name: "narrator", role: "narrator" as const };
const M = { name: "monitor", role: "monitor" as const };
const other = { name: "x", role: "worker" as const, addedBy: "coordinator" };
const coordT = { name: "coordinator", role: "coordinator" as const, addedBy: "" };

describe.each([["worker", "worker"], ["lead", "worker"], ["lead", "reviewer"], ["reviewer", "reviewer"]] as const)("permissions of a %s with a %s helper", (role, helper) => {
	const W = { name: "w", role };
	const own = { name: "h", role: helper, addedBy: "w" };
	const self = { ...W, addedBy: "coordinator" };
	test("read-only operations", () => {
		for (const op of ["status", "models", "channel_list", "read_board", "post_message"] as Operation[]) {
			expect(permitted(op, C)).toBeNull();
			expect(permitted(op, W)).toBeNull();
		}
		expect(permitted("read_board", N)).toBeNull();
		expect(permitted("read_board", M)).toBeNull();
		expect(permitted("status", N)).not.toBeNull();
		expect(permitted("post_message", N)).not.toBeNull();
		expect(permitted("post_message", M)).toBeNull();
	});

	test("kill/revive: coordinator any member; others own helpers only; never the coordinator", () => {
		for (const op of ["kill", "revive"] as Operation[]) {
			expect(permitted(op, C, other)).toBeNull();
			expect(permitted(op, W, own)).toBeNull();
			expect(permitted(op, W, other)).toContain("only helpers it added");
			expect(permitted(op, C, coordT)).not.toBeNull();
			expect(permitted(op, M, other)).not.toBeNull();
		}
	});

	test("model: self and own helpers; any member for the coordinator", () => {
		expect(permitted("model", C, other)).toBeNull();
		expect(permitted("model", C, coordT)).toBeNull();
		expect(permitted("model", W, self)).toBeNull();
		expect(permitted("model", W, own)).toBeNull();
		expect(permitted("model", W, other)).not.toBeNull();
		expect(permitted("model", W, coordT)).not.toBeNull();
		expect(permitted("model", N, self)).not.toBeNull();
	});

	test("fork sources, coordinator-only operations, subscriptions", () => {
		expect(permitted("fork", C, other)).toBeNull();
		expect(permitted("fork", W, self)).toBeNull();
		expect(permitted("fork", W, own)).toBeNull();
		expect(permitted("fork", W, other)).not.toBeNull();
		for (const op of ["finish", "title", "channel_create", "channel_archive"] as Operation[]) {
			expect(permitted(op, C)).toBeNull();
			expect(permitted(op, W)).not.toBeNull();
		}
		expect(permitted("profile", C, other)).toBeNull();
		expect(permitted("profile", C, coordT)).not.toBeNull();
		expect(permitted("profile", W, self)).not.toBeNull();
		expect(permitted("profile", W, own)).not.toBeNull();
		expect(permitted("profile", M, other)).not.toBeNull();
		expect(permitted("channel_subscribe", C, other)).toBeNull();
		expect(permitted("channel_subscribe", W, self)).toBeNull();
		expect(permitted("channel_subscribe", W, own)).toBeNull();
		expect(permitted("channel_subscribe", W, other)).not.toBeNull();
		expect(permitted("channel_subscribe", C, coordT)).not.toBeNull();
	});

	test("wake mode: any member for the coordinator, itself included; self and own helpers for others", () => {
		expect(permitted("wake_mode", C, coordT)).toBeNull();
		expect(permitted("wake_mode", C, other)).toBeNull();
		expect(permitted("wake_mode", W, self)).toBeNull();
		expect(permitted("wake_mode", W, own)).toBeNull();
		expect(permitted("wake_mode", W, other)).not.toBeNull();
		expect(permitted("wake_mode", W, coordT)).not.toBeNull();
		expect(permitted("wake_mode", M, { ...self, name: "monitor" })).not.toBeNull();
	});
});

test("helper depth", () => {
	const added: Record<string, string> = { a: "coordinator", b: "a", c: "b" };
	expect(helperDepth("a", n => added[n])).toBe(1);
	expect(helperDepth("b", n => added[n])).toBe(2);
	expect(helperDepth("c", n => added[n])).toBe(3);
});
