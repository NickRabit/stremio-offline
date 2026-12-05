import { InputHTMLAttributes, Ref, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { t } from "./i18n";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & { ref?: Ref<HTMLInputElement> };

/** A password field with a button that shows or hides what was typed. */
export function PasswordInput({ ref, className, ...props }: Props) {
  const [visible, setVisible] = useState(false);
  const label = t(visible ? "common.hidePassword" : "common.showPassword");
  return <span className="password-field">
    <input {...props} ref={ref} className={className} type={visible ? "text" : "password"}
      {...(visible ? { autoCapitalize: "off", autoCorrect: "off", spellCheck: false } : {})}/>
    <button type="button" className="password-toggle" aria-label={label} title={label} aria-pressed={visible}
      disabled={props.disabled} onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => { event.preventDefault(); setVisible((value) => !value); }}>
      {visible ? <EyeOff aria-hidden/> : <Eye aria-hidden/>}
    </button>
  </span>;
}
