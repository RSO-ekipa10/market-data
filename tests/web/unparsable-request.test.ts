import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { createHarness } from "../support/harness.js";

describe("a request that Node cannot parse", () => {
  it("is logged at trace level without the bytes that carried its token", async () => {
    const h = await createHarness({ logLevel: "trace" });
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    const socket = connect((h.app.server.address() as AddressInfo).port, "127.0.0.1");
    await once(socket, "connect");

    socket.write("GET /v1/market-data/markets HTTP/1.1\r\nAuthorization: Bearer secret-token\r\nno colon here\r\n\r\n");
    const answer = await text(socket);
    await h.close();

    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    const line = h.logLines.find((entry) => entry.includes('"msg":"client error"'));
    expect(JSON.parse(line ?? "null")).toMatchObject({ err: { code: expect.stringMatching(/^HPE_/), message: expect.any(String) } });
    expect(line).not.toContain("rawPacket");
  });
});
