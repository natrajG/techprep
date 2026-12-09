const http = require("node:http");
const { randomBytes } = require("node:crypto");

// One user-initiated import. No listener at startup and no session credentials in the browser.
async function startAssessmentBridge() {
  const token = randomBytes(16).toString("hex");
  let batch = null;
  let expired = false;
  let timer;
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 8000 }, async (req, res) => {
    const finish = status => { res.writeHead(status, { Connection: "close" }); res.end(); };
    if (req.method !== "POST" || req.url !== "/questions" ||
        !/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin || "") ||
        req.headers.authorization !== `Bearer ${token}` ||
        req.headers["content-type"] !== "application/json" || expired || batch) return finish(403);
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) return finish(413);
        chunks.push(chunk);
      }
      const { questions } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Array.isArray(questions) || !questions.length || questions.length > 24 ||
          !questions.every(q => q && typeof q.text === "string" && q.text.trim() &&
            q.text.length <= 3500 && typeof q.unreadable === "boolean")) return finish(400);
      if (expired || batch) return finish(409);
      batch = questions.map(({ text, unreadable }) => ({ text, unreadable }));
      finish(202);
      server.close();
    } catch {
      if (!res.headersSent) finish(400);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  function close() {
    clearTimeout(timer);
    expired = true;
    batch = null;
    server.close();
    server.closeAllConnections();
  }
  timer = setTimeout(close, 120000);
  timer.unref();
  return {
    code: `${server.address().port}.${token}`, close,
    take() {
      if (expired) throw new Error("Pairing expired. Start a new import.");
      const result = batch;
      if (result) close();
      return result;
    },
  };
}
module.exports = { startAssessmentBridge };
