// Renders model-output Markdown to HTML with no window. Run: node markdown.test.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: {
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { Markdown, parse } from "./src/markdown";
      export const html = (text, tail) =>
        renderToStaticMarkup(createElement(Markdown, { text, tail }));
      export { parse };
    `,
    resolveDir: __dirname,
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  write: false,
  logLevel: "silent",
});
const loaded = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  loaded,
  loaded.exports,
  require,
);
const { html } = loaded.exports;
const md = (text) => html(text).replace(/^<div class="md">|<\/div>$/g, "");

// Inline marks.
assert.equal(
  md("**bold**, *it*, _it_, ***both***, ~~gone~~ and `x < y`"),
  "<p><strong>bold</strong>, <em>it</em>, <em>it</em>, <strong><em>both</em></strong>, <del>gone</del> and <code>x &lt; y</code></p>",
);
// Identifiers, arithmetic and lone marks stay text.
assert.equal(
  md("snake_case_name, 2 * 3 * 4, a ** b, ~one~"),
  "<p>snake_case_name, 2 * 3 * 4, a ** b, ~one~</p>",
);
assert.equal(md("\\*not em\\* and \\`tick\\`"), "<p>*not em* and `tick`</p>");
assert.equal(md("*a **b** c*"), "<p><em>a <strong>b</strong> c</em></p>");
assert.equal(
  md("``code with ` inside``"),
  "<p><code>code with ` inside</code></p>",
);
assert.equal(md("```inline```"), "<p><code>inline</code></p>");
// Single newlines are line breaks, as people expect in chat.
assert.equal(md("one\ntwo"), "<p>one<br/>two</p>");
assert.equal(md("cell<br>next"), "<p>cell<br/>next</p>");

// HTML in a reply is text, and links show their address instead of opening.
assert.equal(
  md('<img src=x onerror="alert(1)"> <script>x</script>'),
  "<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &lt;script&gt;x&lt;/script&gt;</p>",
);
assert.equal(
  md("[docs](https://example.com/a_(b)) and [x](javascript:alert(1))"),
  '<p><span><span class="md-link">docs</span><span class="md-url"> (https://example.com/a_(b))</span></span> and <span><span class="md-link">x</span><span class="md-url"> (javascript:alert(1))</span></span></p>',
);
assert.equal(
  md("<https://example.com> and [https://e.com](https://e.com)"),
  '<p><span class="md-url">https://example.com</span> and <span><span class="md-link">https://e.com</span></span></p>',
);
assert(!/<a\b|href=/.test(md("[a](https://x.y) ![i](https://x.y/i.png)")));

// Blocks.
assert.equal(
  md("# Title\n\nText\n### Small #"),
  "<h1>Title</h1><p>Text</p><h3>Small</h3>",
);
assert.equal(
  md("```python title\nif x:\n    print('<b>')\n```\nafter"),
  '<pre class="md-code" data-lang="python"><code>if x:\n    print(&#x27;&lt;b&gt;&#x27;)</code></pre><p>after</p>',
);
assert.equal(
  md("~~~\nraw **not bold**\n~~~"),
  '<pre class="md-code"><code>raw **not bold**</code></pre>',
);
assert.equal(
  md("> quoted *text*\n> more"),
  "<blockquote><p>quoted <em>text</em><br/>more</p></blockquote>",
);
assert.equal(md("a\n\n---\n\nb"), "<p>a</p><div><hr/></div><p>b</p>");

// Lists: tight, loose, nested by two or more spaces, ordered with a start,
// and a list right after a paragraph line.
assert.equal(md("- a\n- b"), "<ul><li><p>a</p></li><li><p>b</p></li></ul>");
assert.equal(md("- a\n\n- b"), "<ul><li><p>a</p></li><li><p>b</p></li></ul>");
assert.equal(
  md("1. one\n  - nested\n2. two"),
  "<ol><li><p>one</p><ul><li><p>nested</p></li></ul></li><li><p>two</p></li></ol>",
);
assert.equal(
  md("3) three\n4) four"),
  '<ol start="3"><li><p>three</p></li><li><p>four</p></li></ol>',
);
assert.equal(
  md("Steps:\n1. first\n2. second"),
  "<p>Steps:</p><ol><li><p>first</p></li><li><p>second</p></li></ol>",
);
assert.equal(
  md("- item\n  continued\n\n  second paragraph\n- next"),
  "<ul><li><p>item<br/>continued</p><p>second paragraph</p></li><li><p>next</p></li></ul>",
);
assert.equal(
  md("- code:\n\n  ```sh\n  ls\n  ```"),
  '<ul><li><p>code:</p><pre class="md-code" data-lang="sh"><code>ls</code></pre></li></ul>',
);
// A year at the start of a sentence doesn't start a list mid-paragraph.
assert.equal(md("Since\n2018. it grew"), "<p>Since<br/>2018. it grew</p>");

// Tables, with alignment, escaped pipes and short rows.
assert.equal(
  md("| a | b |\n|:--|--:|\n| `x\\|y` | **2** |\n| 3 |"),
  '<div class="md-table"><table><thead><tr><th style="text-align:left">a</th><th style="text-align:right">b</th></tr></thead>' +
    '<tbody><tr><td style="text-align:left"><code>x|y</code></td><td style="text-align:right"><strong>2</strong></td></tr>' +
    '<tr><td style="text-align:left">3</td><td style="text-align:right"></td></tr></tbody></table></div>',
);
assert.equal(md("a | b\n---"), "<p>a | b</p><div><hr/></div>");

// While a reply streams: an open fence is code, unfinished marks stay text,
// and the caret goes at the end of the last block.
assert.equal(
  md("Here:\n```js\nlet x = 1;"),
  '<p>Here:</p><pre class="md-code" data-lang="js"><code>let x = 1;</code></pre>',
);
assert.equal(md("**unfinished and `open"), "<p>**unfinished and `open</p>");
assert.equal(md("| a | b |\n|--"), "<p>| a | b |<br/>|--</p>");
const caret = require("react").createElement("i", { id: "caret" });
assert.equal(
  html("text", caret),
  '<div class="md"><p>text<i id="caret"></i></p></div>',
);
assert.equal(
  html("- a\n- b", caret),
  '<div class="md"><ul><li><p>a</p></li><li><p>b<i id="caret"></i></p></li></ul></div>',
);
assert.equal(html("", caret), '<div class="md"><i id="caret"></i></div>');

// Every prefix of a reply renders, as it would while streaming.
const reply = [
  "# Plan",
  "",
  "1. Install with `uv`:",
  "   ```sh",
  "   uv pip install x",
  "   ```",
  "2. Check **the _logs_**.",
  "",
  "| step | time |",
  "|---|---:|",
  "| one | 2 s |",
  "",
  "> Done. See [docs](https://e.com).",
].join("\n");
for (let i = 0; i <= reply.length; i++) html(reply.slice(0, i));
// Large replies stay fast: about 100 KB of mixed text renders in well under a second.
const big = (
  reply +
  "\n\n" +
  "word *em* `c` [l](u) ".repeat(40) +
  "\n\n"
).repeat(100);
assert(big.length > 100000);
const started = Date.now();
html(big);
assert(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
console.log("markdown tests passed");
