// 识别结果里的事件时间变成会议卡 time_iso 的边界：中文数字日期、跨年、星期括注、
// 不存在的日期、带年份的日期。走的是 proposeCards 的真实路径（不桩时间解析）。
//
// 标了 todo 的用例写的是「应当」的行为，现在的代码做不到，属于疑似 bug，
// 见 PR 说明里的「疑似 bug」一节。node:test 会照常执行它们，但失败不计入 fail。
import assert from 'node:assert/strict';
import test from 'node:test';

import { PerceptionResultSchema } from '../../../shared/core/agent/perceive.ts';
import { proposeCards } from '../../../shared/core/agent/propose.ts';
import { resolveChineseTime } from '../../../shared/core/agent/resolve-time.ts';

// 上海时间 2026-08-27（周四）10:00
const NOW = new Date('2026-08-27T02:00:00.000Z');
// 模型自己给的 time_iso，故意填一个和文字对不上的值，看本地解析有没有接管。
const MODEL_TIME_ISO = '2026-09-09T09:00:00+08:00';

function meetingTimeIso(timeText: string, now = NOW): string | null | undefined {
  const extraction = PerceptionResultSchema.parse({
    participants: [],
    events: [{
      kind: 'meeting',
      title: '项目复盘会',
      time_text: timeText,
      time_iso: MODEL_TIME_ISO,
      has_time_signal: true,
      participant_names: [],
      confidence: 'high',
      source_quote: `${timeText}开项目复盘会`,
    }],
  });
  const meeting = proposeCards(extraction, [], [], now).find((card) => card.type === 'create_meeting');
  return meeting?.type === 'create_meeting' ? meeting.payload.time_iso : undefined;
}

test('明确的月日 + 钟点：本地解析覆盖模型给的 time_iso', () => {
  assert.equal(meetingTimeIso('9月2日下午3点'), '2026-09-02T15:00:00+08:00');
  assert.equal(meetingTimeIso('9月2号晚上8:30'), '2026-09-02T20:30:00+08:00');
});

test('中文数字的月日和钟点', () => {
  assert.equal(meetingTimeIso('九月二日下午三点'), '2026-09-02T15:00:00+08:00');
  assert.equal(meetingTimeIso('十二月二十五日上午十点半'), '2026-12-25T10:30:00+08:00');
});

test('日期后面带星期括注不影响解析', () => {
  assert.equal(meetingTimeIso('9月2日（周三）下午3点'), '2026-09-02T15:00:00+08:00');
  assert.equal(meetingTimeIso('9月2日 星期三 15:00'), '2026-09-02T15:00:00+08:00');
});

test('只有日期没有钟点：不编造时刻，time_iso 留空', () => {
  assert.equal(meetingTimeIso('9月2日'), null);
});

test('带年份的日期用写明的那一年', () => {
  assert.equal(meetingTimeIso('2025年12月3日下午3点'), '2025-12-03T15:00:00+08:00');
  assert.equal(meetingTimeIso('2027年1月5日上午9点'), '2027-01-05T09:00:00+08:00');
});

test('跨年：12月31日晚上12点落到下一年 1月1日 0点', () => {
  const lastDay = new Date('2026-12-31T04:00:00.000Z');
  assert.equal(resolveChineseTime('12月31日晚上12点', lastDay), '2027-01-01T00:00:00+08:00');
  assert.equal(meetingTimeIso('12月31日晚上12点', lastDay), '2027-01-01T00:00:00+08:00');
});

test('只有相对时间（明天、下周三）：不在本地锚定，交给模型的值', () => {
  // README：相对时间只在截图里有明确绝对时间戳时锚定，否则留给模型（提示词要求模型给 null）。
  assert.equal(meetingTimeIso('明天下午3点'), MODEL_TIME_ISO);
  assert.equal(meetingTimeIso('下周三上午'), MODEL_TIME_ISO);
});

test(
  '写明年份但那天不存在（2026年2月29日）：应当留空，不能挪到 2028 年',
  { todo: '疑似 bug：pickAbsoluteMonthDay 会往后找最多 8 年，把写明年份的不存在日期改成 2028-02-29' },
  () => {
    assert.equal(meetingTimeIso('2026年2月29日下午3点'), null);
  },
);

test(
  '不存在的日期（9月31日）：应当留空，而不是退回模型给的另一个日期',
  { todo: '疑似 bug：本地解析失败时用 `?? event.time_iso` 退回模型值，文字写 9月31日，卡上却是 9月9日' },
  () => {
    assert.equal(meetingTimeIso('9月31日下午3点'), null);
  },
);
