// Android 本地模式一批上传多张截图时，同一个人在不同截图里出现，
// LocalBatchContactSession 要把他们并成一张建档卡，字段和出处一起合并。
// 这里用真实的 resolveParticipants / proposeCards / LocalBatchContactSession，
// 只把「存库」换成内存里的 Map，模型换成固定回答的桩，和 local/api.ts 里的调用顺序一致。
//
// 标了 todo 的用例写的是「应当」的行为，现在的代码做不到，属于疑似 bug，
// 见 PR 说明里的「疑似 bug」一节。node:test 会照常执行它们，但失败不计入 fail。
import assert from "node:assert/strict";
import test from "node:test";

import { PerceptionResultSchema, type PerceptionResult } from "../../../shared/core/agent/perceive.ts";
import { proposeCards } from "../../../shared/core/agent/propose.ts";
import { resolveParticipants } from "../../../shared/core/agent/resolve.ts";
import type {
  ChatCompletionRequest,
  StructuredOutputProvider,
  StructuredOutputRequest,
} from "../../../shared/core/llm/provider.ts";
import { LocalBatchContactSession } from "../local/batch-contacts";
import type { ActionCardRecord } from "../types";

const NOW = new Date("2026-08-27T04:00:00.000Z");

class FixedDecisionProvider implements StructuredOutputProvider {
  readonly name = "fixed-decision";
  readonly model = "fake";
  calls = 0;

  constructor(private readonly decision: unknown = { decision: "new" }) {}

  async complete(_request: ChatCompletionRequest): Promise<string> {
    throw new Error("complete is not used");
  }

  async generateStructuredOutput<T>(request: StructuredOutputRequest<T>): Promise<T> {
    this.calls += 1;
    return request.schema.parse(this.decision);
  }
}

function participant(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    is_self: false,
    role: "speaker",
    speech_act: "initiate",
    confidence: "high",
    source_quote: `${name}：${JSON.stringify(extra)}`,
    ...extra,
  };
}

function extractionOf(...participants: ReturnType<typeof participant>[]): PerceptionResult {
  return PerceptionResultSchema.parse({ participants, events: [], facts: [], quotes: [] });
}

function createBatch(provider: StructuredOutputProvider = new FixedDecisionProvider()) {
  const session = new LocalBatchContactSession();
  const store = new Map<number, ActionCardRecord>();
  let nextCardId = 1;
  let index = 0;

  async function upload(extraction: PerceptionResult) {
    const batchIndex = index;
    index += 1;
    const screenshotId = batchIndex + 100;
    const contacts = session.listPendingContacts();
    const resolutions = await resolveParticipants({ extraction, contacts, provider });
    const proposed = proposeCards(extraction, resolutions, contacts, NOW);
    const plan = session.prepareScreenshot({
      screenshotId,
      batchIndex,
      extraction,
      resolutions,
      cards: proposed,
    });
    const savedCards = plan.cards.map((card) => {
      const record = {
        ...card,
        id: nextCardId++,
        screenshot_id: screenshotId,
        status: "pending",
        created_at: NOW.toISOString(),
        resolved_contact_id: null,
        resolved_at: null,
      } as ActionCardRecord;
      store.set(record.id, record);
      return record;
    });
    for (const update of plan.pendingCardUpdates) {
      const current = store.get(update.cardId);
      assert.ok(current, `pending update targets unknown card ${update.cardId}`);
      store.set(update.cardId, {
        ...current,
        payload: update.payload,
        source_quote: update.sourceQuote,
      } as ActionCardRecord);
    }
    const updatedAnchorCards = new Map(
      plan.pendingCardUpdates.map((update) => [update.cardId, store.get(update.cardId)!]),
    );
    return session.commitScreenshot({ plan, savedCards, updatedAnchorCards });
  }

  function createContactCards() {
    return [...store.values()].filter((card) => card.type === "create_contact");
  }

  return { session, store, upload, createContactCards };
}

test("同名的人在第二张截图再次出现：只留一张建档卡，公司和职位合并，出处两张都记下", async () => {
  const batch = createBatch();
  await batch.upload(extractionOf(participant("张三", { company: "甲公司" })));
  const second = await batch.upload(extractionOf(participant("张三", { title: "产品总监" })));

  const creates = batch.createContactCards();
  assert.equal(creates.length, 1, JSON.stringify([...batch.store.values()]));
  const anchor = creates[0]!;
  assert.equal(anchor.type, "create_contact");
  if (anchor.type !== "create_contact") throw new Error("unreachable");
  assert.equal(anchor.payload.name, "张三");
  assert.equal(anchor.payload.company, "甲公司");
  assert.equal(anchor.payload.title, "产品总监");
  assert.equal(second.merges.length, 1);
  assert.deepEqual(second.merges[0]!.evidence.map((entry) => entry.screenshot_id), [100, 101]);
  assert.equal(batch.session.listPendingContacts().length, 1);
});

test("英文名大小写和首尾空格不同也并成同一人", async () => {
  const batch = createBatch();
  await batch.upload(extractionOf(participant("Tom Wang", { company: "Acme" })));
  await batch.upload(extractionOf(participant("  TOM WANG ", { title: "CTO" })));

  const creates = batch.createContactCards();
  assert.equal(creates.length, 1);
  const anchor = creates[0]!;
  if (anchor.type !== "create_contact") throw new Error("expected create_contact");
  assert.equal(anchor.payload.name, "Tom Wang");
  assert.equal(anchor.payload.company, "Acme");
  assert.equal(anchor.payload.title, "CTO");
});

test("第二张截图字段缺失时不会把第一张已有的字段冲掉", async () => {
  const batch = createBatch();
  await batch.upload(extractionOf(participant("李四", { company: "乙公司", title: "经理" })));
  await batch.upload(extractionOf(participant("李四")));

  const [anchor] = batch.createContactCards();
  assert.ok(anchor && anchor.type === "create_contact");
  assert.equal(anchor.payload.company, "乙公司");
  assert.equal(anchor.payload.title, "经理");
});

test("不同的人不会被并到一起", async () => {
  const batch = createBatch();
  await batch.upload(extractionOf(participant("张三", { company: "甲公司" })));
  await batch.upload(extractionOf(participant("赵敏", { company: "丙公司" })));

  const names = batch.createContactCards().map((card) =>
    card.type === "create_contact" ? card.payload.name : null);
  assert.deepEqual(names.sort(), ["张三", "赵敏"].sort());
});

test("批内临时联系人的 id 是负数，但不会泄漏进存下来的卡片", async () => {
  const batch = createBatch();
  await batch.upload(extractionOf(participant("张三", { company: "甲公司" })));
  await batch.upload(extractionOf(participant("张三", { title: "产品总监" })));

  assert.ok(batch.session.listPendingContacts().every((contact) => contact.id < 0));
  const serialized = JSON.stringify([...batch.store.values()].map((card) => card.payload));
  assert.doesNotMatch(serialized, /"contact_id":-\d/u);
});

test(
  "OCR 把「王小明」读成「王 小明」：第二张不应再建一张新档",
  { todo: "疑似 bug：和服务端同一处（shared/core/agent/resolve.ts），规范化后完全相同的名字既不算精确命中也进不了近似兜底" },
  async () => {
    const batch = createBatch(new FixedDecisionProvider({ decision: "new" }));
    await batch.upload(extractionOf(participant("王小明", { company: "甲公司" })));
    await batch.upload(extractionOf(participant("王 小明", { title: "经理" })));

    assert.equal(batch.createContactCards().length, 1);
  },
);
