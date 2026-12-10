import assert from "node:assert/strict";
import { it } from "node:test";
import { toToolDeclaration } from "@earendil-works/pi-ai";
import { coreFronts } from "../../src/extension/core-tools.ts";

it("keeps the nine default model-facing declarations within their serialized byte budget", () => {
	const declarations = coreFronts().map((front) => toToolDeclaration(front));
	assert.equal(declarations.length, 9);
	const bytes = Buffer.byteLength(JSON.stringify(declarations));
	// aaddb33d: 4,594 bytes, plus 98 bytes for scoped capability discovery. Deferred tools are not declared here.
	assert.ok(bytes <= 4_692, `core tool declarations are ${bytes} UTF-8 bytes`);
});
