// Khi trang không chạy trong claude.ai, thay claude.use("sample") bằng lời gọi tới /api/sample của máy chủ.
(function () {
  if (window.claude && typeof window.claude.use === "function") return;

  function fail(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
  }

  async function sample(input, opts) {
    opts = opts || {};
    var messages = typeof input === "string" ? [{ role: "user", content: input }] : input;
    var res = await fetch("/api/sample", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: messages, modelTier: opts.modelTier || "default" }),
      signal: opts.signal,
    });
    if (!res.ok) {
      var err = {};
      try { err = await res.json(); } catch (e) {}
      throw fail(err.code || "api_error", err.message || "Lỗi máy chủ (" + res.status + ")");
    }
    var reader = res.body.getReader();
    var dec = new TextDecoder();
    var buf = "", text = "";
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      var lines = buf.split("\n");
      buf = lines.pop();
      for (var i = 0; i < lines.length; i++) {
        if (!lines[i]) continue;
        var m = JSON.parse(lines[i]);
        if (m.error) throw fail(m.error.code, m.error.message);
        if (m.d) {
          text += m.d;
          if (opts.onText) opts.onText({ text: text, delta: m.d });
        }
        if (m.done) return { text: m.text, truncated: !!m.truncated };
      }
    }
    throw fail("api_error", "Kết nối bị ngắt giữa chừng");
  }

  sample.json = async function (input, opts) {
    var r = await sample(input, opts);
    var t = r.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    try { return JSON.parse(t); } catch (e) {}
    var a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a > -1 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw fail("bad_json", "Phản hồi không phải JSON");
  };

  window.claude = {
    use: function (name) {
      return Promise.resolve(name === "sample" ? sample : null);
    },
  };
})();
