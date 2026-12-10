import { describe, expect, it } from 'vitest';
import { findBlocking } from '../scripts/audit-lib.mjs';

const now = new Date('2026-12-09T00:00:00.000Z');

/** npm audit --json の最小形（metadata と vulnerabilities だけ）。 */
function audit(vulnerabilities) {
  return {
    auditReportVersion: 2,
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }, dependencies: { total: 0 } },
    vulnerabilities,
  };
}

const highVulnerability = {
  name: 'left-pad',
  severity: 'high',
  via: [{ source: 1234, url: 'https://github.com/advisories/GHSA-xxxx', title: 'Prototype Pollution', name: 'left-pad' }],
};

describe('npm audit のゲート（issue #49）', () => {
  it('脆弱性が無ければ何も返さない', () => {
    expect(findBlocking(audit({}), [], now)).toEqual([]);
    expect(findBlocking(audit({ low: { name: 'a', severity: 'low', via: ['a'] } }), [], now)).toEqual([]);
    expect(findBlocking(audit({ moderate: { name: 'a', severity: 'moderate', via: ['a'] } }), [], now)).toEqual([]);
  });

  it('未許可の high を返す（via の文字列とオブジェクトを集める）', () => {
    const vulnerabilities = {
      'left-pad': highVulnerability,
      'via-string': { name: 'via-string', severity: 'high', via: ['left-pad'] },
    };
    expect(findBlocking(audit(vulnerabilities), [], now)).toEqual([
      {
        package: 'left-pad',
        severity: 'high',
        entries: ['1234', 'https://github.com/advisories/GHSA-xxxx', 'Prototype Pollution', 'left-pad'],
      },
      { package: 'via-string', severity: 'high', entries: ['left-pad'] },
    ]);
  });

  it('期限内の allowlist は許可し、package か id が違えば許可しない', () => {
    const allowlist = [{ package: 'left-pad', id: 1234, expires: '2027-01-31', reason: '上流の修正待ち' }];
    expect(findBlocking(audit({ 'left-pad': highVulnerability }), allowlist, now)).toEqual([]);

    // id 省略なら package 一致だけで許可する
    expect(
      findBlocking(audit({ 'left-pad': highVulnerability }), [{ package: 'left-pad', expires: '2027-01-31' }], now),
    ).toEqual([]);

    // id が via に無い
    expect(
      findBlocking(
        audit({ 'left-pad': highVulnerability }),
        [{ package: 'left-pad', id: 9999, expires: '2027-01-31', reason: '別の勧告' }],
        now,
      ),
    ).toHaveLength(1);

    // package が違う
    expect(
      findBlocking(audit({ 'left-pad': highVulnerability }), [{ package: 'other', expires: '2027-01-31' }], now),
    ).toHaveLength(1);
  });

  it('期限切れ・期限なし・読めない期限は許可しない（CI が落ちる）', () => {
    const vulnerabilities = { 'left-pad': highVulnerability };
    for (const expires of ['2026-12-08', '', 'not-a-date', undefined]) {
      expect(findBlocking(audit(vulnerabilities), [{ package: 'left-pad', expires, reason: '期限切れ' }], now)).toEqual(
        [
          {
            package: 'left-pad',
            severity: 'high',
            entries: ['1234', 'https://github.com/advisories/GHSA-xxxx', 'Prototype Pollution', 'left-pad'],
          },
        ],
      );
    }
  });

  it('critical も対象にする', () => {
    const blocking = findBlocking(audit({ 'bad-pkg': { name: 'bad-pkg', severity: 'critical', via: ['bad-pkg'] } }), [], now);
    expect(blocking).toEqual([{ package: 'bad-pkg', severity: 'critical', entries: ['bad-pkg'] }]);
  });

  it('metadata が無ければ throw する（レジストリ障害を素通りさせない）', () => {
    expect(() => findBlocking({ vulnerabilities: {} }, [], now)).toThrow(/metadata/);
    expect(() => findBlocking({}, [], now)).toThrow(/metadata/);
  });
});
