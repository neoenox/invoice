import { describe, expect, it } from 'vitest';
import { csvCell } from '../shared/csv';

describe('csvCell', () => {
  it('数式として評価される先頭文字には引用符を前置する', () => {
    expect(csvCell('=A1')).toBe("'=A1");
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-1+1')).toBe("'-1+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\t=1+1')).toBe("'\t=1+1");
    expect(csvCell('\r=1+1')).toBe("\"'\r=1+1\"");
  });

  it('先頭以外の記号は変更しない', () => {
    expect(csvCell('A1=B1')).toBe('A1=B1');
    expect(csvCell('単価-100')).toBe('単価-100');
  });

  it('カンマ・引用符・改行を含むときだけ引用して二重化する', () => {
    expect(csvCell('1,000')).toBe('"1,000"');
    expect(csvCell('"quote"')).toBe('"""quote"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell('a\r\nb')).toBe('"a\r\nb"');
    expect(csvCell('=A1,"x"')).toBe("\"'=A1,\"\"x\"\"\"");
  });

  it('日本語や通常の文字列はそのまま返す', () => {
    expect(csvCell('株式会社サンプル')).toBe('株式会社サンプル');
    expect(csvCell('2026-12-09')).toBe('2026-12-09');
    expect(csvCell('')).toBe('');
  });

  it('数値は数式対策の対象外', () => {
    expect(csvCell(-100)).toBe('-100');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(10000)).toBe('10000');
    expect(csvCell(-100).startsWith("'")).toBe(false);
  });
});
