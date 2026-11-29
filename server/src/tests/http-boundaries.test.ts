// 服务端对外边界：客户端传坏的请求、坏的路径 id、模型吐出不合规的结果时，
// 服务端不应该把半截数据写进库或磁盘，也不应该把内部报错原样回给客户端。
//
// 标了 todo 的用例写的是「应当」的行为，现在的代码做不到，属于疑似 bug，
// 见 PR 说明里的「疑似 bug」一节。node:test 会照常执行它们，但失败不计入 fail。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type {
  ChatCompletionRequest,
  StructuredOutputProvider,
  StructuredOutputRequest,
} from '../../../shared/core/llm/provider.ts';
import { StructuredOutputError } from '../../../shared/core/llm/provider.ts';
import { buildApp } from '../app.ts';
import { MailuoDb } from '../db.ts';

type Harness = {
  app: ReturnType<typeof buildApp>;
  db: MailuoDb;
  screenshotDir: string;
  calls: { perceive: number; textProvider: number; insights: number };
  close: () => Promise<void>;
};

function fakeTextProvider(output: () => unknown): StructuredOutputProvider {
  return {
    name: 'fake-text',
    model: 'fake-text-model',
    async complete(_request: ChatCompletionRequest) {
      throw new Error('complete is not used');
    },
    async generateStructuredOutput<T>(request: StructuredOutputRequest<T>): Promise<T> {
      // 和真实 provider 一样：模型输出必须过 schema 才会交给后面的流程，
      // 不合格时抛 StructuredOutputError（真实 provider 重试后也是抛这个）。
      const raw = output();
      const parsed = request.schema.safeParse(raw);
      if (!parsed.success) {
        throw new StructuredOutputError({
          message: 'model output failed schema validation',
          provider: 'fake-text',
          model: 'fake-text-model',
          rawText: JSON.stringify(raw),
          attempt: 1,
        });
      }
      return parsed.data;
    },
  };
}

function createHarness(textOutput: () => unknown = () => {
  throw new Error('text model must not be called');
}): Harness {
  const directory = mkdtempSync(join(tmpdir(), 'mailuo-boundary-'));
  const screenshotDir = join(directory, 'screenshots');
  const previousScreenshotDir = process.env.SCREENSHOT_DIR;
  process.env.SCREENSHOT_DIR = screenshotDir;
  const db = new MailuoDb(join(directory, 'mailuo.sqlite'));
  const calls = { perceive: 0, textProvider: 0, insights: 0 };
  const app = buildApp({
    db,
    webRoot: false,
    async perceiveScreenshot() {
      calls.perceive += 1;
      return { participants: [], events: [], facts: [], quotes: [] };
    },
    createTextProvider() {
      calls.textProvider += 1;
      return fakeTextProvider(textOutput);
    },
    async generateInsights() {
      calls.insights += 1;
      return { requested_contact_ids: [], processed_contact_ids: [], skipped_contact_ids: [], generated: [] };
    },
  });

  return {
    app,
    db,
    screenshotDir,
    calls,
    async close() {
      await app.close();
      db.close();
      if (previousScreenshotDir === undefined) {
        delete process.env.SCREENSHOT_DIR;
      } else {
        process.env.SCREENSHOT_DIR = previousScreenshotDir;
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function countRows(db: MailuoDb, table: 'screenshots' | 'action_cards' | 'contacts' | 'observations') {
  const row = db.getNativeDatabase().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

function storedFiles(screenshotDir: string): string[] {
  return existsSync(screenshotDir) ? readdirSync(screenshotDir) : [];
}

function multipart(parts: Array<{ name: string; contentType: string; value: Buffer }>) {
  const boundary = '----mailuo-boundary-test';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="shot"\r\n` +
        `Content-Type: ${part.contentType}\r\n\r\n`,
    ));
    chunks.push(part.value, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertNoInternalLeak(body: string) {
  // 回给客户端的报错里不该出现堆栈或框架内部错误名。
  assert.doesNotMatch(body, /\bat [^\s]+ \(|node_modules|FST_|stack/u);
}

// ---------------------------------------------------------------------------
// 1. 客户端发来的请求本身就坏了：坏 JSON、错的 Content-Type、超大图片
// ---------------------------------------------------------------------------

const badClientRequests = [
  {
    name: 'POST /api/notes 的 JSON 写坏了',
    request: {
      method: 'POST' as const,
      url: '/api/notes',
      headers: { 'content-type': 'application/json' },
      payload: '{"text": "张三：明天见"',
    },
  },
  {
    name: 'POST /api/cards/:id/confirm 的 JSON 写坏了',
    request: {
      method: 'POST' as const,
      url: '/api/cards/1/confirm',
      headers: { 'content-type': 'application/json' },
      payload: '{payload:',
    },
  },
  {
    name: 'POST /api/screenshots 发的是 JSON 而不是 multipart',
    request: {
      method: 'POST' as const,
      url: '/api/screenshots',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ image: 'not-a-file' }),
    },
  },
];

for (const { name, request } of badClientRequests) {
  test(`${name}：不写库、不调模型、报错不带内部细节`, async () => {
    const harness = createHarness();
    try {
      const response = await harness.app.inject(request);

      assert.ok(response.statusCode >= 400, `expected an error status, got ${response.statusCode}`);
      const body = response.json();
      assert.equal(body.ok, false);
      assert.equal(typeof body.error.message, 'string');
      assertNoInternalLeak(response.body);
      assert.equal(countRows(harness.db, 'screenshots'), 0);
      assert.equal(countRows(harness.db, 'action_cards'), 0);
      assert.equal(harness.calls.perceive, 0);
      assert.equal(harness.calls.textProvider, 0);
      assert.deepEqual(storedFiles(harness.screenshotDir), []);
    } finally {
      await harness.close();
    }
  });

  test(
    `${name}：应当回 4xx（客户端的错），而不是 500 INTERNAL_ERROR`,
    { todo: '疑似 bug：Fastify 自己抛的 4xx 错误被 toHttpError 统一改写成 500' },
    async () => {
      const harness = createHarness();
      try {
        const response = await harness.app.inject(request);
        assert.ok(
          response.statusCode >= 400 && response.statusCode < 500,
          `expected 4xx, got ${response.statusCode} ${response.body}`,
        );
      } finally {
        await harness.close();
      }
    },
  );
}

test('POST /api/screenshots 超过 1MB 的图片：不进库、磁盘上不留半截文件、不调视觉模型', async () => {
  const harness = createHarness();
  try {
    const oversized = Buffer.concat([PNG_HEADER, Buffer.alloc(2 * 1024 * 1024, 7)]);
    const { body, contentType } = multipart([{ name: 'image', contentType: 'image/png', value: oversized }]);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/screenshots',
      headers: { 'content-type': contentType },
      payload: body,
    });

    assert.ok(response.statusCode >= 400, `expected an error status, got ${response.statusCode}`);
    assert.equal(response.json().ok, false);
    assertNoInternalLeak(response.body);
    assert.equal(harness.calls.perceive, 0);
    assert.equal(countRows(harness.db, 'screenshots'), 0);
    assert.deepEqual(storedFiles(harness.screenshotDir), []);
  } finally {
    await harness.close();
  }
});

test(
  'POST /api/screenshots 超过 1MB 的图片：应当回 413 并说明是图片太大',
  { todo: '疑似 bug：multipart 默认 1MB 上限触发后客户端只看到 500 "Unexpected server error"' },
  async () => {
    const harness = createHarness();
    try {
      const oversized = Buffer.concat([PNG_HEADER, Buffer.alloc(2 * 1024 * 1024, 7)]);
      const { body, contentType } = multipart([{ name: 'image', contentType: 'image/png', value: oversized }]);
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/screenshots',
        headers: { 'content-type': contentType },
        payload: body,
      });
      assert.equal(response.statusCode, 413, response.body);
    } finally {
      await harness.close();
    }
  },
);

test('POST /api/screenshots 刚好 1MB 以内的图片照常处理（上限不误伤正常截图）', async () => {
  const harness = createHarness();
  try {
    const nearLimit = Buffer.concat([PNG_HEADER, Buffer.alloc(1024 * 1024 - 64, 7)]);
    const { body, contentType } = multipart([{ name: 'image', contentType: 'image/png', value: nearLimit }]);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/screenshots',
      headers: { 'content-type': contentType },
      payload: body,
    });

    assert.equal(response.statusCode, 201, response.body);
    assert.equal(harness.calls.perceive, 1);
    assert.equal(countRows(harness.db, 'screenshots'), 1);
    assert.equal(storedFiles(harness.screenshotDir).length, 1);
  } finally {
    await harness.close();
  }
});

test('POST /api/screenshots 不支持的图片类型（svg）在落盘前被拒，后面的字段不再处理', async () => {
  const harness = createHarness();
  try {
    const { body, contentType } = multipart([
      { name: 'image', contentType: 'image/svg+xml', value: Buffer.from('<svg onload="x"/>') },
    ]);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/screenshots',
      headers: { 'content-type': contentType },
      payload: body,
    });

    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'UNSUPPORTED_IMAGE_TYPE');
    assert.equal(harness.calls.perceive, 0);
    assert.equal(countRows(harness.db, 'screenshots'), 0);
    assert.deepEqual(storedFiles(harness.screenshotDir), []);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 2. 路径里的 id
// ---------------------------------------------------------------------------

const idRoutes = [
  { method: 'GET' as const, url: (id: string) => `/api/contacts/${id}` },
  { method: 'GET' as const, url: (id: string) => `/api/screenshots/${id}` },
  { method: 'POST' as const, url: (id: string) => `/api/cards/${id}/confirm` },
  { method: 'POST' as const, url: (id: string) => `/api/cards/${id}/reject` },
];

// 9007199254740993 超出 Number 能精确表示的整数范围，会被四舍五入成别的 id。
const clearlyInvalidIds = ['0', '-1', 'abc', '1.5', '9007199254740993', '%20'];

for (const route of idRoutes) {
  test(`${route.method} ${route.url(':id')} 拒绝明显不合法的 id（400 INVALID_ID）`, async () => {
    const harness = createHarness();
    try {
      for (const id of clearlyInvalidIds) {
        const response = await harness.app.inject({
          method: route.method,
          url: route.url(id),
          ...(route.method === 'POST' ? { payload: {} } : {}),
        });
        assert.equal(response.statusCode, 400, `id ${JSON.stringify(id)} -> ${response.body}`);
        assert.equal(response.json().error.code, 'INVALID_ID', `id ${JSON.stringify(id)}`);
      }
    } finally {
      await harness.close();
    }
  });
}

test(
  'GET /api/contacts/:id 应当只认十进制正整数，"1e3" "0x1" "1.0" " 1" 不能被当成别的 id',
  { todo: '疑似 bug：parsePositiveId 用 Number() 解析，1e3 读成 1000、0x1 读成 1' },
  async () => {
    const harness = createHarness();
    try {
      for (const id of ['1e3', '0x1', '1.0', '%201']) {
        const response = await harness.app.inject({ method: 'GET', url: `/api/contacts/${id}` });
        assert.equal(response.statusCode, 400, `id ${JSON.stringify(id)} -> ${response.body}`);
      }
    } finally {
      await harness.close();
    }
  },
);

// ---------------------------------------------------------------------------
// 3. 模型输出写进存储前的校验
// ---------------------------------------------------------------------------

function participant(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    is_self: false,
    role: 'speaker',
    speech_act: 'initiate',
    confidence: 'high',
    source_quote: `${name}：下周找你聊`,
    ...extra,
  };
}

test('模型输出不合 schema（参与者缺 confidence）：回 502，库里不留截图记录和卡片', async () => {
  const harness = createHarness(() => ({
    participants: [{ name: '张三', is_self: false, source_quote: '张三：你好' }],
    events: [],
    facts: [],
    quotes: [],
  }));
  try {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/notes',
      payload: { text: '张三：你好' },
    });

    assert.equal(response.statusCode, 502, response.body);
    assert.equal(response.json().error.code, 'LLM_SCHEMA_ERROR');
    assertNoInternalLeak(response.body);
    assert.equal(countRows(harness.db, 'screenshots'), 0);
    assert.equal(countRows(harness.db, 'action_cards'), 0);
  } finally {
    await harness.close();
  }
});

test('模型给出全是空格的人名：卡片可以生成，但确认时被拦下（422），不会建出空名联系人', async () => {
  const harness = createHarness(() => ({
    participants: [participant('   ')],
    events: [],
    facts: [],
    quotes: [],
  }));
  try {
    const upload = await harness.app.inject({
      method: 'POST',
      url: '/api/notes',
      payload: { text: '某人：下周找你聊' },
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const createCard = upload.json().data.cards.find(
      (card: { type: string }) => card.type === 'create_contact',
    );
    assert.ok(createCard, 'expected the blank-name participant to reach a create_contact card');

    const confirm = await harness.app.inject({
      method: 'POST',
      url: `/api/cards/${createCard.id}/confirm`,
      payload: {},
    });

    assert.equal(confirm.statusCode, 422, confirm.body);
    assert.equal(countRows(harness.db, 'contacts'), 0);
    assert.equal(countRows(harness.db, 'observations'), 0);
    assert.equal(harness.db.getStoredActionCardById(createCard.id)?.status, 'pending');
    assert.equal(harness.calls.insights, 0);
  } finally {
    await harness.close();
  }
});

test(
  '模型给出全是空格的人名：应当在提议阶段就丢掉，不给用户看一张没有名字的建档卡',
  { todo: '疑似 bug：PerceptionParticipantSchema 的 name 只要求 min(1)，"   " 能一路进到 create_contact 卡' },
  async () => {
    const harness = createHarness(() => ({
      participants: [participant('   ')],
      events: [],
      facts: [],
      quotes: [],
    }));
    try {
      const upload = await harness.app.inject({
        method: 'POST',
        url: '/api/notes',
        payload: { text: '某人：下周找你聊' },
      });
      const cards = upload.json().data?.cards ?? [];
      assert.equal(
        cards.filter((card: { type: string }) => card.type === 'create_contact').length,
        0,
      );
    } finally {
      await harness.close();
    }
  },
);

test('确认时用户改过的 payload 不合 schema：422，卡片仍是 pending，库里什么都没写', async () => {
  const harness = createHarness(() => ({
    participants: [participant('李四', { company: '甲公司' })],
    events: [],
    facts: [],
    quotes: [],
  }));
  try {
    const upload = await harness.app.inject({
      method: 'POST',
      url: '/api/notes',
      payload: { text: '李四：下周找你聊' },
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const createCard = upload.json().data.cards.find(
      (card: { type: string }) => card.type === 'create_contact',
    );
    assert.ok(createCard);

    const badPayloads = [
      { name: '' },
      { name: '李四', company: 42 },
      { name: '李四', is_admin: true },
      { name: '我' },
      'not-an-object',
    ];
    for (const payload of badPayloads) {
      const confirm = await harness.app.inject({
        method: 'POST',
        url: `/api/cards/${createCard.id}/confirm`,
        payload: { payload },
      });
      assert.equal(confirm.statusCode, 422, `${JSON.stringify(payload)} -> ${confirm.body}`);
      assert.equal(confirm.json().ok, false);
    }

    const unknownBodyKey = await harness.app.inject({
      method: 'POST',
      url: `/api/cards/${createCard.id}/confirm`,
      payload: { payload: { name: '李四' }, resolved_contact_id: 'x' },
    });
    assert.equal(unknownBodyKey.statusCode, 422, unknownBodyKey.body);

    assert.equal(countRows(harness.db, 'contacts'), 0);
    assert.equal(countRows(harness.db, 'observations'), 0);
    assert.equal(harness.db.getStoredActionCardById(createCard.id)?.status, 'pending');
    assert.equal(harness.calls.insights, 0);

    // 合法的 payload 仍然能确认，说明上面的 422 不是卡片本身坏了。
    const ok = await harness.app.inject({
      method: 'POST',
      url: `/api/cards/${createCard.id}/confirm`,
      payload: { payload: { name: '  李四  ', company: ' 甲公司 ' } },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const [contact] = harness.db.listContacts();
    assert.equal(contact?.canonical_name, '李四');
    assert.equal(contact?.company, '甲公司');
  } finally {
    await harness.close();
  }
});
