// 同一个人换个写法出现时，人物归并（resolveParticipants）和行动卡提议（proposeCards）
// 能不能认出是同一个人：大小写、首尾空格、别名、中英混排、全角、中间的空格和间隔号。
//
// 标了 todo 的用例写的是「应当」的行为，现在的代码做不到，属于疑似 bug，
// 见 PR 说明里的「疑似 bug」一节。node:test 会照常执行它们，但失败不计入 fail。
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PerceptionResultSchema,
  type PerceptionResult,
} from '../../../shared/core/agent/perceive.ts';
import { proposeCards } from '../../../shared/core/agent/propose.ts';
import {
  resolveParticipants,
  type ResolvableContact,
} from '../../../shared/core/agent/resolve.ts';
import type {
  ChatCompletionRequest,
  StructuredOutputProvider,
  StructuredOutputRequest,
} from '../../../shared/core/llm/provider.ts';

const NOW = new Date('2026-08-27T02:00:00.000Z');

// 模型在归并时永远回答「这是新人」。归并逻辑里专门有一道「近似名兜底」，
// 就是为了防模型这样答错时直接建出重复联系人。
class AlwaysNewProvider implements StructuredOutputProvider {
  readonly name = 'always-new';
  readonly model = 'fake';
  calls = 0;

  async complete(_request: ChatCompletionRequest): Promise<string> {
    throw new Error('complete is not used');
  }

  async generateStructuredOutput<T>(request: StructuredOutputRequest<T>): Promise<T> {
    this.calls += 1;
    return request.schema.parse({ decision: 'new' });
  }
}

function participant(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    is_self: false,
    role: 'speaker',
    speech_act: 'initiate',
    confidence: 'high',
    source_quote: `${name}：周五一起吃饭`,
    ...extra,
  };
}

function extractionOf(...participants: ReturnType<typeof participant>[]): PerceptionResult {
  return PerceptionResultSchema.parse({ participants, events: [], facts: [], quotes: [] });
}

const library: ResolvableContact[] = [
  { id: 7, canonical_name: 'Tom Wang', aliases: ['王总', 'tom'], company: '甲公司' },
  { id: 8, canonical_name: '王小明', aliases: [], company: null },
  { id: 9, canonical_name: '李雷 Lei', aliases: [], company: null },
];

test('精确命中：大小写、首尾空格、别名、中英混排都直接认出，不调模型', async () => {
  const provider = new AlwaysNewProvider();
  const resolutions = await resolveParticipants({
    extraction: extractionOf(
      participant('  TOM WANG '),
      participant('王总'),
      participant('Tom'),
      participant('李雷 lei'),
    ),
    contacts: library,
    provider,
  });

  assert.deepEqual(
    resolutions.map((resolution) => [resolution.participant_name, resolution.status, resolution.status === 'same_as' ? resolution.contact_id : null]),
    [
      ['  TOM WANG ', 'same_as', 7],
      ['王总', 'same_as', 7],
      ['Tom', 'same_as', 7],
      ['李雷 lei', 'same_as', 9],
    ],
  );
  assert.equal(provider.calls, 0);
});

test('近似名兜底：差一个字的名字，模型说是新人也不直接建档，改成让用户选', async () => {
  const resolutions = await resolveParticipants({
    extraction: extractionOf(participant('王小朋'), participant('Tom Wan')),
    contacts: library,
    provider: new AlwaysNewProvider(),
  });

  assert.deepEqual(
    resolutions.map((resolution) => [resolution.participant_name, resolution.status, resolution.status === 'unsure' ? resolution.candidate_ids : null]),
    [
      ['王小朋', 'unsure', [8]],
      ['Tom Wan', 'unsure', [7]],
    ],
  );
});

test('近似名兜底不误伤：完全不同的名字照常按模型判断为新人', async () => {
  const resolutions = await resolveParticipants({
    extraction: extractionOf(participant('赵敏'), participant('Jerry Chen')),
    contacts: library,
    provider: new AlwaysNewProvider(),
  });

  assert.deepEqual(resolutions.map((resolution) => resolution.status), ['new', 'new']);
});

// 下面三种写法和库里的人「规范化之后完全一样」（距离 0），比上面差一个字的还像，
// 却既不算精确命中（精确命中只做 trim + 小写），也进不了近似名兜底（兜底只认距离恰好等于 1）。
const sameAfterNormalization = [
  { name: '王 小明', expected: 8, why: '中文名中间多了空格（OCR 常见）' },
  { name: 'Ｔｏｍ Ｗａｎｇ', expected: 7, why: '全角英文' },
  { name: 'Tom·Wang', expected: 7, why: '间隔号代替空格' },
];

for (const variant of sameAfterNormalization) {
  test(
    `规范化后完全相同的写法「${variant.name}」（${variant.why}）：不应被当成新人`,
    {},
    async () => {
      const [resolution] = await resolveParticipants({
        extraction: extractionOf(participant(variant.name)),
        contacts: library,
        provider: new AlwaysNewProvider(),
      });

      assert.ok(resolution);
      assert.notEqual(resolution.status, 'new', JSON.stringify(resolution));
      const ids = resolution.status === 'same_as'
        ? [resolution.contact_id]
        : resolution.status === 'unsure'
          ? resolution.candidate_ids
          : [];
      assert.ok(ids.includes(variant.expected), JSON.stringify(resolution));
    },
  );
}

test('「我」和自己的发言不建联系人，也不进归并', async () => {
  const provider = new AlwaysNewProvider();
  const extraction = extractionOf(
    participant('我', { is_self: true }),
    participant(' 我 '),
    participant('张三'),
  );
  const resolutions = await resolveParticipants({ extraction, contacts: [], provider });

  assert.deepEqual(resolutions.map((resolution) => resolution.participant_name), ['张三']);
  const cards = proposeCards(extraction, resolutions, [], NOW);
  const createdNames = cards.flatMap((card) => card.type === 'create_contact' ? [card.payload.name] : []);
  assert.deepEqual(createdNames, ['张三']);
});

test('已在库里的人再次出现：生成补充字段的更新卡，不重复建档；字段缺失时不生成空更新', async () => {
  const extraction = extractionOf(
    participant('tom wang', { title: '销售总监' }),
    participant('王小明'),
  );
  const resolutions = await resolveParticipants({
    extraction,
    contacts: library,
    provider: new AlwaysNewProvider(),
  });
  const cards = proposeCards(extraction, resolutions, library, NOW);

  assert.equal(cards.filter((card) => card.type === 'create_contact').length, 0);
  const updates = cards.flatMap((card) => card.type === 'update_contact' ? [card.payload] : []);
  assert.equal(updates.length, 1, JSON.stringify(cards));
  assert.equal(updates[0]?.contact_id, 7);
  assert.deepEqual(updates[0]?.changes, { title: { old: null, new: '销售总监' } });
});

test(
  '同一张截图里同一个人出现两次（大小写不同）：应当只生成一张建档卡',
  {},
  async () => {
    const extraction = extractionOf(
      participant('Tom Wang', { company: '甲公司' }),
      participant('tom wang', { title: '经理' }),
    );
    const resolutions = await resolveParticipants({ extraction, contacts: [] });
    const cards = proposeCards(extraction, resolutions, [], NOW);

    assert.equal(cards.filter((card) => card.type === 'create_contact').length, 1, JSON.stringify(cards));
  },
);

test('拉丁名去空格后相同只进 unsure，绝不直接 same_as：「Lin A」不会被当成库里的「Li Na」', async () => {
  const contacts: ResolvableContact[] = [{ id: 21, canonical_name: 'Li Na', aliases: [], company: null }];
  const resolve = (name: string) => resolveParticipants({
    extraction: extractionOf(participant(name)),
    contacts,
    provider: new AlwaysNewProvider(),
  });

  const [linA] = await resolve('Lin A');
  assert.equal(linA?.status, 'unsure', JSON.stringify(linA));
  assert.deepEqual(linA?.status === 'unsure' ? linA.candidate_ids : [], [21]);

  const [liDashNa] = await resolve('Li-Na');
  assert.equal(liDashNa?.status, 'unsure', JSON.stringify(liDashNa));

  // 第一档：多空格、全角空白合并后是精确命中。
  const [spaced] = await resolve('Li  Na');
  assert.equal(spaced?.status, 'same_as', JSON.stringify(spaced));
  assert.equal(spaced?.status === 'same_as' ? spaced.source : null, 'exact');
  const [cjk] = await resolveParticipants({
    extraction: extractionOf(participant('王　小明')),
    contacts: [{ id: 22, canonical_name: '王小明', aliases: [], company: null }],
    provider: new AlwaysNewProvider(),
  });
  assert.equal(cjk?.status, 'same_as', JSON.stringify(cjk));
});

test('模型直接答 same_as 时，只有去空格标点才相同的拉丁名也降为 unsure；认别名不受影响', async () => {
  const contacts: ResolvableContact[] = [
    { id: 21, canonical_name: 'Li Na', aliases: [], company: null },
    { id: 7, canonical_name: 'Tom Wang', aliases: ['王总'], company: null },
  ];
  const sameAsProvider = (id: number) => ({
    generateStructuredOutput: async () => ({ decision: 'same_as', contact_id: id }),
  }) as never;

  for (const name of ['Lin A', 'LiNa', 'Li-Na', 'Li·Na']) {
    const [resolution] = await resolveParticipants({
      extraction: extractionOf(participant(name)),
      contacts,
      provider: sameAsProvider(21),
    });
    assert.equal(resolution?.status, 'unsure', `${name}: ${JSON.stringify(resolution)}`);
    assert.deepEqual(resolution?.status === 'unsure' ? resolution.candidate_ids : [], [21]);
  }

  const [alias] = await resolveParticipants({
    extraction: extractionOf(participant('小王同学')),
    contacts,
    provider: sameAsProvider(7),
  });
  assert.equal(alias?.status, 'same_as');
});

test('第一档：间隔号两边的空白也去掉（维吾尔族名「阿卜杜 · 热合曼」）算精确命中', async () => {
  const [resolution] = await resolveParticipants({
    extraction: extractionOf(participant('阿卜杜 · 热合曼')),
    contacts: [{ id: 31, canonical_name: '阿卜杜·热合曼', aliases: [], company: null }],
    provider: new AlwaysNewProvider(),
  });
  assert.equal(resolution?.status, 'same_as', JSON.stringify(resolution));
  assert.equal(resolution?.status === 'same_as' ? resolution.source : null, 'exact');
});

test('同图合并建档卡：冲突字段不静默丢（进 notes）、confidence 取高、source_quote 拼接、显示名用 NFKC 写法', async () => {
  const extraction = extractionOf(
    participant('Ｔｏｍ Ｗａｎｇ', { company: '甲公司', phone: '111', confidence: 'low' }),
    participant('Tom Wang', { company: '乙公司', title: '经理', confidence: 'high' }),
  );
  const resolutions = await resolveParticipants({ extraction, contacts: [] });
  const cards = proposeCards(extraction, resolutions, [], NOW);
  const creates = cards.flatMap((card) => card.type === 'create_contact' ? [card] : []);

  assert.equal(creates.length, 1);
  const [card] = creates;
  assert.equal(card?.payload.name, 'Tom Wang');
  assert.equal(card?.payload.company, '甲公司');
  assert.equal(card?.payload.phone, '111');
  assert.equal(card?.payload.title, '经理');
  assert.match(card?.payload.notes ?? '', /乙公司/u);
  assert.equal(card?.confidence, 'high');
  assert.match(card?.source_quote ?? '', /Ｔｏｍ Ｗａｎｇ[\s\S]*Tom Wang/u);
});

test('同图合并建档卡：一边是 unsure 则整体 unsure，候选取并集', async () => {
  const contacts: ResolvableContact[] = [
    { id: 41, canonical_name: 'Tom Wan', aliases: [], company: null },
  ];
  const extraction = extractionOf(participant('Tom Wang'), participant('tom  wang'));
  const resolutions = await resolveParticipants({ extraction, contacts, provider: new AlwaysNewProvider() });
  resolutions[1] = { ...resolutions[0]!, participant_name: 'tom  wang' } as typeof resolutions[number];
  const cards = proposeCards(extraction, resolutions, contacts, NOW);
  const creates = cards.flatMap((card) => card.type === 'create_contact' ? [card] : []);

  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0]?.disambiguation?.candidates.map((c) => c.contact_id), [41]);
});

test('全空白的事件参与者名、事实主语、引语发言人在解析时被丢掉/置空，不让整次识别失败', () => {
  const result = PerceptionResultSchema.parse({
    participants: [participant('张三')],
    events: [{
      kind: 'meeting', title: '饭局', time_text: '', time_iso: null, has_time_signal: false,
      participant_names: ['张三', '   '], confidence: 'high', source_quote: '饭局',
    }],
    facts: [
      { subject_name: '  ', field: 'company', value: '甲', confidence: 'high', source_quote: 'x' },
      { subject_name: '张三', field: 'company', value: '乙', confidence: 'high', source_quote: 'y' },
    ],
    quotes: [{ speaker_name: ' ', text: '好', source_quote: '好' }],
  });
  assert.deepEqual(result.events[0]?.participant_names, ['张三']);
  assert.deepEqual(result.facts.map((fact) => fact.subject_name), ['张三']);
  assert.equal(result.quotes[0]?.speaker_name, null);
});

test('合并卡显示名：纯汉字名用去掉中间空白的写法', async () => {
  const extraction = extractionOf(participant('王 小明', { company: '甲公司' }), participant('王小明'));
  const resolutions = await resolveParticipants({ extraction, contacts: [] });
  const cards = proposeCards(extraction, resolutions, [], NOW);
  const creates = cards.flatMap((card) => card.type === 'create_contact' ? [card] : []);
  assert.equal(creates.length, 1);
  assert.equal(creates[0]?.payload.name, '王小明');
});
