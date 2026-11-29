// 同一张截图里同一个人写法不同（空格/全角/大小写）：只出一张建档卡，
// 所有卡片都要能依次确认成功，参与者（含会议卡）都挂上 contact_id。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildApp } from '../app.ts';
import { MailuoDb } from '../db.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

async function runScenario(names: [string, string]) {
  const directory = mkdtempSync(join(tmpdir(), 'mailuo-spelling-'));
  const previous = process.env.SCREENSHOT_DIR;
  process.env.SCREENSHOT_DIR = join(directory, 's');
  const db = new MailuoDb(join(directory, 'm.sqlite'));
  const app = buildApp({
    db,
    webRoot: false,
    async perceiveScreenshot() {
      return {
        participants: names.map((name, index) => ({
          name,
          is_self: false,
          role: 'speaker' as const,
          speech_act: 'initiate' as const,
          confidence: 'high' as const,
          source_quote: `${name}：周五一起吃饭${index}`,
        })),
        events: [{
          kind: 'meeting' as const,
          title: '饭局',
          time_text: '9月5日晚上7点',
          time_iso: null,
          has_time_signal: true,
          participant_names: [names[1]],
          confidence: 'high' as const,
          source_quote: '9月5日晚上7点饭局',
        }],
        facts: [],
        quotes: [],
      };
    },
    createTextProvider() {
      throw new Error('text model must not be called');
    },
    async generateInsights() {
      return { requested_contact_ids: [], processed_contact_ids: [], skipped_contact_ids: [], generated: [] };
    },
  });
  try {
    const boundary = '----x';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="shot"\r\nContent-Type: image/png\r\n\r\n`),
      PNG,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const upload = await app.inject({
      method: 'POST',
      url: '/api/screenshots',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const cards = upload.json().data.cards as Array<{ id: number; type: string }>;
    const confirmed: Array<{ status: number; type: string; body: string }> = [];
    for (const card of cards) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/cards/${card.id}/confirm`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      confirmed.push({ status: response.statusCode, type: card.type, body: response.body });
    }
    return { cards, confirmed };
  } finally {
    await app.close();
    db.close();
    if (previous === undefined) delete process.env.SCREENSHOT_DIR;
    else process.env.SCREENSHOT_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const names of [['王 小明', '王小明'], ['Ｔｏｍ Ｗａｎｇ', 'Tom Wang'], ['Tom Wang', 'tom  wang']] as Array<[string, string]>) {
  test(`同图两种写法「${names[0]}」「${names[1]}」：一张建档卡，所有卡片都能确认，会议参与者挂上 contact_id`, async () => {
    const { cards, confirmed } = await runScenario(names);
    assert.equal(cards.filter((card) => card.type === 'create_contact').length, 1);
    for (const item of confirmed) {
      assert.equal(item.status, 200, `${item.type}: ${item.body}`);
    }
    const meeting = confirmed.find((item) => item.type === 'create_meeting');
    assert.ok(meeting);
    const participants = JSON.parse(meeting.body).data.card.payload.participants as Array<{ contact_id?: number }>;
    assert.ok(participants.length > 0);
    assert.ok(participants.every((participant) => typeof participant.contact_id === 'number'), meeting.body);
  });
}
