interface Props {
  id: string;
  /** 通常のフォーム送信用の name（省略可）。 */
  name?: string;
  label: string;
  autoComplete?: string;
  minLength?: number;
  hint?: string;
  required?: boolean;
  /** 制御したい場合は value + onChange を渡す。省略するとブラウザ管理（非制御）。 */
  value?: string;
  onChange?: (value: string) => void;
  defaultValue?: string;
}

/**
 * パスワード入力欄。
 *
 * OS/ブラウザの IME が日本語のままだとパスワードが打ちにくいので、
 * 入力欄単位で「英語」であることを示す指定を全部入れておく。
 * パスワードマネージャが認識できるよう name と autocomplete を必ず付ける。
 */
export function PasswordField({
  id,
  name,
  label,
  autoComplete,
  minLength,
  hint,
  required = true,
  value,
  onChange,
  defaultValue,
}: Props) {
  const controlled = value !== undefined;

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        className="input input-password"
        type="password"
        lang="en"
        inputMode="text"
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        minLength={minLength}
        required={required}
        defaultValue={controlled ? undefined : defaultValue}
        value={controlled ? value : undefined}
        onChange={controlled ? (event) => onChange?.(event.target.value) : undefined}
      />
      {hint ? <p className="hint">{hint}</p> : null}
    </div>
  );
}
