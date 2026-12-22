import { describe, expect, it } from "vitest";
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from "./body.js";

describe("bounded request bodies", () => {
  it("rejects a declared body length before reading", async () => {
    const request = new Request("https://api.example.com/test", {
      method: "POST",
      headers: { "Content-Length": "5" },
      body: "valid",
    });
    await expect(readBoundedRequestText(request, 4))
      .rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  it("rejects a chunked body as soon as it crosses the limit", async () => {
    const request = chunkedRequest(["abc", "def"]);
    await expect(readBoundedRequestText(request, 5))
      .rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  it("reads a body at the exact byte limit", async () => {
    const request = chunkedRequest(["ab", "cde"]);
    await expect(readBoundedRequestText(request, 5)).resolves.toBe("abcde");
  });
});

function chunkedRequest(chunks: string[]): Request {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunk));
    },
  });
  return new Request("https://api.example.com/test", {
    method: "POST",
    body,
    ...({ duplex: "half" } as RequestInit),
  });
}
