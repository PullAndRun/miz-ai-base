import { expect, test } from "bun:test";
import type { VtbConfig } from "@/config";
import type { VtbContributionEvent, VtbRepository } from "@/vtb";
import { createVtbLiveEventManager } from "@/vtb-live-events";

type Command = { cmd: string; data: Record<string, unknown> };

const gift = (overrides: Record<string, unknown> = {}) => ({
  uid: 42, uname: "观众", giftId: 567, giftName: "测试礼物", num: 2,
  price: 1000, total_coin: 2000, coin_type: "gold", tid: "transaction-1", ...overrides,
});

const runGiftCommands = async (commands: readonly Command[]) => {
  const originalFetch = globalThis.fetch;
  const originalSocket = globalThis.WebSocket;
  const recorded = new Map<string, VtbContributionEvent>();
  const opened = Promise.withResolvers<TestWebSocket>();
  class TestWebSocket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => {
        this.dispatchEvent(new Event("open"));
        opened.resolve(this);
      });
    }
    send() {}
    close() { this.dispatchEvent(new Event("close")); }
  }
  const repository = {
    async recordLiveContributionEvent(event: VtbContributionEvent) {
      if (recorded.has(event.eventId)) return false;
      recorded.set(event.eventId, event);
      return true;
    },
  } as VtbRepository;
  const settings = {
    liveEventEnabled: true, liveEventTokenApiUrl: "https://fixture.invalid/token",
    liveEventApiUrl: "wss://fixture.invalid/socket", liveEventMaxConnections: 1,
    liveEventConnectIntervalMs: 0, liveEventReconnectBaseMs: 10, liveEventReconnectMaxMs: 10,
  } as VtbConfig;
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const manager = createVtbLiveEventManager(settings, repository, logger);
  let openTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    globalThis.fetch = Object.assign(
      async () => Response.json({ code: 0, data: { token: "fixture-token" } }),
      { preconnect: originalFetch.preconnect },
    );
    globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
    openTimeout = setTimeout(() => opened.reject(new Error("fixture connection did not open")), 1_500);
    manager.start("123", "主播", "987", new Date("2026-12-30T10:00:00Z"));
    const socket = await opened.promise;
    for (const command of commands) {
      const body = new TextEncoder().encode(JSON.stringify(command));
      const bytes = new Uint8Array(16 + body.length);
      const header = new DataView(bytes.buffer);
      header.setUint32(0, bytes.length);
      header.setUint16(4, 16);
      header.setUint16(6, 1);
      header.setUint32(8, 5);
      bytes.set(body, 16);
      socket.dispatchEvent(new MessageEvent("message", { data: bytes.buffer }));
    }
    await manager.flush("123");
    return [...recorded.values()].map(({ amount, count, kind }) => ({ amount, count, kind }));
  } finally {
    clearTimeout(openTimeout);
    await manager.stopAll();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalSocket;
  }
};

test("a combo progress message and a replay do not count a paid gift twice", async () => {
  const purchase = gift();
  expect(await runGiftCommands([
    { cmd: "SEND_GIFT", data: purchase },
    { cmd: "SEND_GIFT_V2", data: purchase },
    { cmd: "COMBO_SEND", data: { uid: 42, uname: "观众", gift_name: "测试礼物", batch_combo_id: "combo-1", combo_num: 2, combo_total_coin: 2000, coin_type: "gold" } },
    { cmd: "COMBO_SEND", data: { uid: 42, batch_combo_id: "combo-1", combo_num: 3, combo_total_coin: 3000, coin_type: "gold" } },
    { cmd: "SEND_GIFT", data: gift({ tid: "transaction-2", num: 1, total_coin: 1000 }) },
  ])).toEqual([{ amount: 2000, count: 2, kind: "gift" }, { amount: 1000, count: 1, kind: "gift" }]);
});

test.each([
  ["silver gifts", { coin_type: "silver" }],
  ["gold gifts with explicit zero paid", { total_coin: 0 }],
  ["gifts with only a list price", { total_coin: undefined }],
  ["gifts with an unconfirmed currency", { coin_type: undefined }],
])("does not credit %s to the paid leaderboard", async (_name, overrides) => {
  expect(await runGiftCommands([{ cmd: "SEND_GIFT", data: gift(overrides) }])).toEqual([]);
});

test("uses the reported paid total for a blind-box gift, not the revealed item price", async () => {
  expect(await runGiftCommands([{
    cmd: "SEND_GIFT", data: gift({ num: 3, price: 50000, total_coin: 4500, blind_gift: { original_gift_price: 1500 } }),
  }])).toEqual([{ amount: 4500, count: 3, kind: "gift" }]);
});

test("does not change Super Chat contribution amounts", async () => {
  expect(await runGiftCommands([{ cmd: "SUPER_CHAT_MESSAGE", data: { uid: 42, id: 77, price: 30 } }]))
    .toEqual([{ amount: 30000, count: 1, kind: "super-chat" }]);
});
