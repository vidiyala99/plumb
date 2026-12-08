// Sign-in (/signin): rollout C's split. Cloudflare Access does the sign-in (one-time email code or Google); this page
// checks the email shape and hands off. Access is not set up yet, so the hand-off URL 404s until it is.
import { useEffect, useState, type FormEvent, type MouseEvent } from "react";
import { Link } from "react-router-dom";
import { Mark, SELFHOST } from "./Home";
import "./home.css";

const ACCESS = "/cdn-cgi/access/login?redirect_url=%2Foverview";
// A full page load: the shell routes same-origin links inside the SPA, and /cdn-cgi/ is Cloudflare's, not ours.
const toAccess = (e?: MouseEvent | FormEvent) => { e?.preventDefault(); location.assign(ACCESS); };

export default function Signin() {
  useEffect(() => { document.title = "Sign in, Plumb"; }, []);
  const [err, setErr] = useState("");
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const v = (new FormData(e.currentTarget).get("email") as string).trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) { setErr("Enter a full email address, like you@company.com."); return; }
    toAccess();
  };
  return (
    <div className="lp signin">
      <div className="l">
        <Link className="brand" to="/" aria-label="Plumb home"><Mark /><span>Plumb</span></Link>
        <div>
          <h1 className="h">Your funnel opens where your leads are.</h1>
          <p>Sign in with the email your Plumb was set up for. Plumb reads HubSpot read-only and never writes.</p>
        </div>
        <p className="fine">Open source, MIT. Sign-in is run by Cloudflare Access.</p>
      </div>
      <main className="r">
        <form className="form" noValidate onSubmit={submit}>
          <h2>Sign in to Plumb</h2>
          <p className="hint">Cloudflare Access emails you a one-time code.</p>
          <label htmlFor="si-em">Work email</label>
          <input id="si-em" name="email" type="email" placeholder="you@company.com" autoComplete="email"
            aria-invalid={!!err} aria-describedby={err ? "si-err" : undefined} onChange={() => err && setErr("")} />
          {err && <p className="err" id="si-err" role="alert">{err}</p>}
          <button className="b red" type="submit">Sign in with email</button>
          <div className="or">or</div>
          <a className="b" href={ACCESS} onClick={toAccess}>Continue with Google</a>
          <p className="alt">No account yet? <Link to="/overview">Open the demo</Link> or <a href={SELFHOST}>deploy your own</a>.</p>
        </form>
      </main>
    </div>
  );
}
