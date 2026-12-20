import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../public/game-review.js', import.meta.url), 'utf8');
const canonical = ['身体安全','心理安全','社交安全','经济安全','数字权益'];
const target = '  window.GameReview = moduleAPI;';
assert(source.includes(target));
const sandbox = { window:{location:{href:'https://example.test/'}}, URL };
vm.runInNewContext(source.replace(target, '  window.fixture = { buildReviewData, computeRadars, buildStructuredPrompt, buildReportHtml };\n' + target), sandbox);
const { buildReviewData, computeRadars, buildStructuredPrompt, buildReportHtml } = sandbox.window.fixture;
const session = {id:41, started_at:1, ended_at:2, game_mode:'standard', final_score:17};
const game = labels => buildReviewData(session, labels.map((safetyType,i) => ({
  id:i+1, session_id:41, type:'card_choice', ts:i+1, payload:JSON.stringify({safetyType,choice:'A'})
})));
const risk = data => ({...data.risk});

test('real card-choice fields populate the canonical five axes', () => {
  const observed = computeRadars(game(canonical));
  assert.deepEqual(risk(observed), Object.fromEntries(canonical.map(label => [label,1])));
  assert.equal(observed.unknownRiskCount,0);
});
test('workbook alias counts, historical society/unknown are not relabeled', () => {
  const data = game(['数字权益安全','数字权益','社会安全','其他']);
  const observed = computeRadars(data, {'数字权益':999});
  assert.equal(observed.risk['数字权益'],2);
  assert.equal(observed.unknownRiskCount,2);
  const html = buildReportHtml({},data,observed,[],[],{});
  assert.match(html,/2 张卡的类别未记录或无法识别/);
  assert.match(html,/数字权益/);
});
test('all-unknown is not an observed zero radar or model guess', () => {
  const data = game(['其他','']);
  const observed = computeRadars(data, {'数字权益':999});
  assert.equal(observed.risk['数字权益'],0);
  assert.equal(observed.unknownRiskCount,2);
  const html = buildReportHtml({riskComment:'应隐藏'},data,observed,[],[],{});
  assert.match(html,/无法绘制风险雷达/);
  assert.match(html,/2 张卡的类别未记录或无法识别/);
  assert.doesNotMatch(html,/应隐藏/);
});
test('model prompt includes observations instead of requesting numeric risk data', () => {
  const prompt = buildStructuredPrompt(game(['数字权益','其他']));
  assert.match(prompt,/"observedRiskCounts"/);
  assert.match(prompt,/"数字权益": 1/);
  assert.match(prompt,/"unknownRiskCount": 1/);
  assert.doesNotMatch(prompt,/"riskRadar":/);
});