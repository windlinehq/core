import { expect, test } from "bun:test";
import { corePackageName } from "@windline/core";

test("loads the core package entry point", () => {
  expect(corePackageName).toBe("@windline/core");
});
