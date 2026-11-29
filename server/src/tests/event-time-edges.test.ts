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
  {},
  () => {
    assert.equal(meetingTimeIso('2026年2月29日下午3点'), null);
  },
);

test(
  '不存在的日期（9月31日）：应当留空，而不是退回模型给的另一个日期',
  {},
  () => {
    assert.equal(meetingTimeIso('9月31日下午3点'), null);
  },
);

test('月日本身不合法才把 time_iso 置 null（2月30日、13月1日、9月32日）', () => {
  for (const text of ['2月30日下午3点', '13月1日下午3点', '9月32日下午3点', '9月0日下午3点']) {
    assert.equal(meetingTimeIso(text), null, text);
  }
});

test('日期合法只是钟点解析失败：保留模型给的值，不清空', () => {
  for (const text of ['9月9日下午0点30', '9月9日24点']) {
    assert.equal(meetingTimeIso(text), MODEL_TIME_ISO, text);
  }
});

test('两位年份和今年/明年也算写明年份：不存在的日期返回 null，不挪到后面的闰年', () => {
  assert.equal(resolveChineseTime('26年2月29日下午3点', NOW), null);
  assert.equal(resolveChineseTime('今年2月29日下午3点', NOW), null);
  assert.equal(resolveChineseTime('明年2月29日下午3点', NOW), null);
  assert.equal(resolveChineseTime('28年2月29日下午3点', NOW), '2028-02-29T15:00:00+08:00');
});

// 日期后面紧跟时段词/约/星期/PM、区间、一刻、相邻两个钟点：旧代码把日期丢了（落到当天或锚点），钟点也不对。
test('日期后带「晚/早/约/周X/PM」前缀：日期保留，钟点正确', () => {
  const cases: Array<[string, string]> = [
    ['9月9日晚7点', '2026-09-09T19:00:00+08:00'],
    ['9月9号周三晚7点', '2026-09-09T19:00:00+08:00'],
    ['9月9日 早8点', '2026-09-09T08:00:00+08:00'],
    ['9月9日 PM3:00', '2026-09-09T15:00:00+08:00'],
    ['9月9日9:00PM', '2026-09-09T21:00:00+08:00'],
    ['9月9日约3点', '2026-09-09T03:00:00+08:00'],
    ['9月9日晚7:30', '2026-09-09T19:30:00+08:00'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(resolveChineseTime(text, NOW), expected, text);
  }
});

test('区间只取起点；一刻/三刻；相邻两个钟点取第一个', () => {
  assert.equal(resolveChineseTime('9月9日至10日晚上7点', NOW), '2026-09-09T19:00:00+08:00');
  // 终点带完整月日：保持原来取终点日期的行为（钟点按最近的「下午」取 15:00）。
  assert.equal(resolveChineseTime('下午3点到9月10日上午10点', NOW), '2026-09-10T15:00:00+08:00');
  assert.equal(resolveChineseTime('9月9日下午三点一刻', NOW), '2026-09-09T15:15:00+08:00');
  assert.equal(resolveChineseTime('9月9日下午三点三刻', NOW), '2026-09-09T15:45:00+08:00');
  assert.equal(resolveChineseTime('9点 10点', NOW), '2026-08-28T09:00:00+08:00');
});

test('单字「早」「晚」不是时段词：整段里出现它们不能覆盖真正的时段（回归）', () => {
  const clockOf = (text: string) => resolveChineseTime(text, NOW)?.slice(11, 16);
  const cases: Array<[string, string]> = [
    ['9月9日下午3点，早点到', '15:00'],
    ['下午3点（早餐会）', '15:00'],
    ['下午3点 不早于2点到', '15:00'],
    ['下午3点 提早10分钟', '15:00'],
    ['下午2点 最早', '14:00'],
    ['下午三点 早', '15:00'],
    ['中午12点（早点出发）', '12:00'],
    ['晚上7点 早到有座', '19:00'],
    ['15:00 早点到', '15:00'],
    ['8点 晚到的请联系我', '08:00'],
    ['10点 晚饭后散', '10:00'],
    ['9月9日 早8点', '08:00'],
    ['9月9日晚7点', '19:00'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(clockOf(text), expected, text);
  }
});

test('区间：终点带完整月日时保持原行为（取终点那一天）；只有不带月的「X日」才借钟点', () => {
  assert.equal(meetingTimeIso('9月9日到9月10日下午3点'), '2026-09-10T15:00:00+08:00');
  assert.equal(meetingTimeIso('十月一日到十月七日上午十点'), '2026-10-07T10:00:00+08:00');
  assert.equal(meetingTimeIso('2026年9月9日到2026年9月10日下午3点'), '2026-09-10T15:00:00+08:00');
  assert.equal(meetingTimeIso('9月9日至10日晚上7点'), '2026-09-09T19:00:00+08:00');
});

test('两位年份、今年/明年走真实 proposeCards 路径', () => {
  assert.equal(meetingTimeIso('明年3月1日下午3点'), '2027-03-01T15:00:00+08:00');
  assert.equal(meetingTimeIso('今年12月1日下午3点'), '2026-12-01T15:00:00+08:00');
  assert.equal(meetingTimeIso('26年3月1日下午3点'), '2026-03-01T15:00:00+08:00');
  assert.equal(meetingTimeIso('99年3月1日下午3点'), '1999-03-01T15:00:00+08:00');
  assert.equal(meetingTimeIso('26年2月29日下午3点'), null);
  assert.equal(meetingTimeIso('明年2月29日下午3点'), null);
  assert.equal(meetingTimeIso('28年2月29日下午3点'), '2028-02-29T15:00:00+08:00');
});
