import { readQuestions } from "./read.mjs";

const button = document.querySelector("#send"), status = document.querySelector("#status");
button.onclick = async () => {
  button.disabled = true;
  try {
    const match = /^(\d{1,5})\.([0-9a-f]{32})$/.exec(document.querySelector("#code").value.trim());
    if (!match || +match[1] > 65535) throw new Error("Enter the pairing code from the desktop app.");
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readQuestions });
    if (!frame?.result) throw new Error("No readable organizer-enabled questions on this page.");
    const response = await fetch(`http://127.0.0.1:${match[1]}/questions`, {
      method: "POST", redirect: "error", credentials: "omit",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${match[2]}` },
      body: JSON.stringify({ questions: frame.result }),
    });
    if (!response.ok) throw new Error("Import rejected. Use a new pairing code and try again.");
    status.textContent = "Sent to the visible TechPrep assessment window.";
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
};
