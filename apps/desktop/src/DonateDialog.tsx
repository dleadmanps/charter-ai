import { useEffect, useState } from "react";
import appIcon from "../src-tauri/icons/128x128.png";
import { DONATE_URL, openLink } from "./PaneLinks";

/**
 * Shown once every time the app opens (REQ-048-46z): logo and name at the top, an X at the top left,
 * the open-source message and a large Donate button. Donate opens the Stripe page and closes the dialog.
 */
export function DonateDialog() {
  const [open, setOpen] = useState(true);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;
  return (
    <div className="donate-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="donate-dialog" role="dialog" aria-modal="true" aria-labelledby="donate-title">
        <button type="button" className="donate-close" aria-label="Close" onClick={() => setOpen(false)}>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" fill="none" />
          </svg>
        </button>
        <div className="donate-brand">
          <img src={appIcon} alt="" width={64} height={64} />
          <span>Charter AI</span>
        </div>
        <h2 id="donate-title">Help Keep the Software Maintained</h2>
        <p>
          Charter AI is open source (GPLv3) and will always be free to use. Donations to keep us motivated to maintain the
          free software is greatly appreciated
        </p>
        <button
          type="button"
          className="donate-big"
          onClick={() => {
            openLink(DONATE_URL);
            setOpen(false);
          }}
        >
          Donate
        </button>
      </div>
    </div>
  );
}
