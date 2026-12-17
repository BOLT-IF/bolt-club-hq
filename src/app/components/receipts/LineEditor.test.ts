import { describe, expect, it } from "vitest";

import { singleLine } from "./LineEditor";

describe("singleLine", () => {
  it("turns any newline run into one space", () => {
    expect(singleLine("a\nb")).toBe("a b");
    expect(singleLine("a\r\n\r\nb")).toBe("a b");
    expect(singleLine("a \n b")).toBe("a b");
    expect(singleLine("no newline")).toBe("no newline");
  });
});
