const test = require("node:test");
const assert = require("node:assert/strict");
const { startAssessmentBridge } = require("../assessment-bridge");

test("desktop import requires a paired extension and delivers one ordered batch", async t => {
  const bridge = await startAssessmentBridge();
  t.after(bridge.close);
  const [port, token] = bridge.code.split(".");
  const questions = [{ text: "First?\nA\nB", unreadable: false }, { text: "Diagram", unreadable: true }];
  const send = (origin, key, data) => fetch(`http://127.0.0.1:${port}/questions`, {
    method: "POST", headers: { Origin: origin, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ questions: data }),
  });
  const extension = "chrome-extension://" + "a".repeat(32);
  assert.equal((await send("https://example.org", token, questions)).status, 403);
  assert.equal((await send(extension, "wrong", questions)).status, 403);
  assert.equal((await send(extension, token, [])).status, 400);
  assert.equal(bridge.take(), null);
  assert.equal((await send(extension, token, questions)).status, 202);
  assert.deepEqual(bridge.take(), questions);
  assert.throws(() => bridge.take(), /expired/);
});
