import { useState } from "react";
import "./cloud-config-landing.css";

export default function CloudConfigLanding() {
  const [copied, setCopied] = useState(false);
  const link = window.location.href;
  const id = window.location.pathname.split("/").filter(Boolean).slice(-1)[0] || "";

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <main className="cloud-landing">
      <section className="cloud-landing-card">
        <div className="cloud-landing-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 18a4.6 4.6 0 0 1-.4-9.2A6 6 0 0 1 18 7a5 5 0 0 1 .2 10H7Z" />
            <path d="M12 11v7m-3-3 3 3 3-3" />
          </svg>
        </div>
        <p className="cloud-landing-eyebrow">ETUZA TUNNEL PLUS</p>
        <h1>Cloud Configure</h1>
        <p className="cloud-landing-intro">
          You have received an encrypted ETUZA configuration link.
          Import it directly inside the ETUZA TUNNEL PLUS app.
        </p>

        <div className="cloud-landing-steps">
          <div><span>1</span><p>Open <strong>ETUZA TUNNEL PLUS</strong>.</p></div>
          <div><span>2</span><p>Go to <strong>Config / Servers</strong> and tap <strong>IMPORT</strong>.</p></div>
          <div><span>3</span><p>Paste this link and import. The app decrypts it automatically.</p></div>
        </div>

        <button className="cloud-landing-copy" type="button" onClick={copyLink}>
          {copied ? "LINK COPIED" : "COPY CLOUD LINK"}
        </button>
        <p className="cloud-landing-id">Link ID: {id}</p>
        <p className="cloud-landing-note">
          The link key stays in the URL fragment and is not sent to the cloud server.
          Import expiry and the maximum number of imports are checked by ETUZA.
        </p>
        <a className="cloud-landing-home" href="/">ETUZA Tunnel Plus website</a>
      </section>
    </main>
  );
}
