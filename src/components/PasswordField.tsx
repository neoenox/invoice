interface Props {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  minLength?: number;
  hint?: string;
}

/**
 * パスワード入力欄。
 *
 * OS/ブラウザの IME が日本語のままだとパスワードが打ちにくいので、
 * 入力欄単位で「英語」であることを示す指定を全部入れておく。
 * （`ime-mode` は古い仕様だが、対応ブラウザでは有効）
 */
export function PasswordField({ id, label, value, onChange, autoComplete, minLength, hint }: Props) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input input-password"
        type="password"
        lang="en"
        inputMode="text"
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        autoSave="off"
        spellCheck={false}
        minLength={minLength}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required
      />
      {hint ? <p className="hint">{hint}</p> : null}
    </div>
  );
}
