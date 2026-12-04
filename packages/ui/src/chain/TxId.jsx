import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { shortHash } from "./format.js";

/**
 * A txid or outpoint in mono, shortened in the middle; the full value is in the
 * accessible name and copied by the button. With `href` the hash links to an explorer.
 */
export function TxId({ value, href, label = "İşlem", copy = true, className, ...rest }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!value) return null;
  const short = shortHash(value);
  const classes = ["ct-txid", className].filter(Boolean).join(" ");
  const doCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <span className={classes} {...rest}>
      {href ? (
        <a
          className="ct-txid__hash"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title={value}
          aria-label={`${label} ${value}`}
        >
          {short}
        </a>
      ) : (
        <code className="ct-txid__hash" title={value}>
          <span aria-hidden="true">{short}</span>
          <span className="ct-visually-hidden">{`${label} ${value}`}</span>
        </code>
      )}
      {copy && (
        <button
          type="button"
          className="ct-txid__copy"
          onClick={doCopy}
          aria-label={copied ? "Kopyalandı" : `${label} kimliğini kopyala`}
        >
          {copied ? <Check size={16} strokeWidth={1.5} aria-hidden="true" /> : <Copy size={16} strokeWidth={1.5} aria-hidden="true" />}
        </button>
      )}
    </span>
  );
}
