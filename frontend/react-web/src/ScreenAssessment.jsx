import { useEffect, useState } from "react";
import { authFetch } from "./auth.mjs";
import "./screen-assessment.css";

export default function ScreenAssessment() {
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState(false);
  const [access, setAccess] = useState("checking");
  async function checkPlan() {
    setAccess("checking");
    try {
      const res = await authFetch(`${import.meta.env.VITE_API_URL || ""}/api/v1/subscription/status`);
      if (!res.ok) throw new Error(res.status === 401 ? "Sign in again to check your plan." : "Could not verify your subscription.");
      const active = (await res.json()).has_active === true;
      setAccess(active ? "active" : "locked");
      setMessage("");
      return active;
    } catch (e) { setMessage(e.message); setAccess("error"); return false; }
  }
  useEffect(() => { checkPlan(); }, []);
  async function pair() {
    setBusy(true);
    setMessage("");
    setItems([]);
    try { if (await checkPlan()) setCode(await window.assessment.pair()); }
    catch (e) { setMessage(e.message); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (!code) return;
    let active = true, timer;
    async function take() {
      try {
        const batch = await window.assessment.take();
        if (!active) return;
        if (!batch) { timer = setTimeout(take, 400); return; }
        setItems(batch);
        setCode("");
      } catch (e) { if (active) { setMessage(e.message); setCode(""); } }
    }
    take();
    return () => { active = false; clearTimeout(timer); };
  }, [code]);

  async function answer() {
    setBusy(true);
    setMessage("Generating answers...");
    try {
      const questions = items.filter(q => !q.unreadable).map(q => q.text);
      const response = await authFetch(`${import.meta.env.VITE_API_URL || ""}/api/v1/assessment/answers`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ questions }),
      });
      if (!response.ok) {
        if (response.status === 402) setAccess("locked");
        const detail = (await response.json().catch(() => ({}))).detail;
        throw new Error(typeof detail === "string" ? detail : `Request failed (${response.status}).`);
      }
      const { answers } = await response.json();
      let i = 0;
      setItems(items.map(q => q.unreadable ? q : { ...q, answer: answers[i++] }));
      setMessage("");
    } catch (e) { setMessage(e.message); }
    finally { setBusy(false); }
  }
  const readable = items.filter(q => !q.unreadable).length;
  const answered = items.filter(q => q.answer).length;
  return <main className="assessment-workspace"><div className="assessment-inner">
    <header><strong>TechPrep</strong><span>Included with all active plans</span></header>
    <h1>Screen Assessment</h1>
    <p className="assessment-lead">Read questions from an organizer-enabled tab. Review the text before sending it to AI.</p>
    {access !== "active" ? <section className="assessment-connect"><small>SUBSCRIPTION</small>
      <h2>{access === "checking" ? "Checking your subscription..." : access === "locked" ? "Active subscription required" : "Subscription unavailable"}</h2>
      {access === "locked" && <p>Activate or renew a TechPrep plan before pairing your browser or generating answers.</p>}
      {access !== "checking" && <button onClick={checkPlan}>Check subscription again</button>}
    </section> : <>
    <section className="assessment-connect">
      <small>BROWSER CONNECTION</small>
      <h2>{code ? "Connect your browser" : items.length ? "Import another section" : "Start with your assessment tab"}</h2>
      <p>{code ? "Paste this single-use code into the TechPrep extension. It expires in two minutes." :
        "Open the assessment in Chrome or Edge, then pair the TechPrep extension."}</p>
      {!code && <button disabled={busy} onClick={pair}>Pair browser extension</button>}
      <p><a href="/techprep-assessment-extension.zip" download>Download the Chrome / Edge extension</a>.
        {" "}Extract the ZIP and select Load unpacked in your browser's extensions developer mode.</p>
      {code && <code>{code}</code>}
    </section>
    {!!items.length && <section><div className="assessment-summary"><h2>Imported questions</h2>
      <span>{answered ? `${answered} answered` : `${readable} readable`} / {items.length}</span></div>
      <ol>{items.map((q, i) => <li key={i}><small>QUESTION {String(i + 1).padStart(2, "0")}</small>
      <p>{q.text}</p>{q.answer && <div className="assessment-answer"><strong>Answer</strong><p>{q.answer}</p></div>}
      </li>)}</ol>
    </section>}
    {items.some(q => !q.unreadable && !q.answer) && <button disabled={busy} onClick={answer}>Send {readable} {readable === 1 ? "question" : "questions"} to AI</button>}
    </>}
    <p role="status">{message}</p>
    <footer>Text only. No screenshots, recording, or background reading.</footer>
  </div></main>;
}
